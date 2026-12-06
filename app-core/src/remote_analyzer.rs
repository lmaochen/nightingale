//! Client for the optional remote GPU analyzer (`docker/modal_analyzer.py`).
//!
//! The remote service runs the same pipeline as the bundled analyzer. A job
//! uploads the song (plus fetched lyrics and any reusable cache files), polls
//! for progress, and downloads the produced cache files next to the local ones.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tracing::warn;
use ureq::Agent;

use crate::error::NightingaleError;

const URL_ENV: &str = "NIGHTINGALE_REMOTE_ANALYZER_URL";
const TOKEN_ENV: &str = "NIGHTINGALE_REMOTE_ANALYZER_TOKEN";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Covers a cold start of the remote container, which holds the request open.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(180);
const POLL_INTERVAL: Duration = Duration::from_secs(2);
const JOB_TIMEOUT: Duration = Duration::from_secs(3600);
const MAX_POLL_FAILURES: u32 = 5;
const MAX_RESULT_FILES: usize = 8;
const MAX_RESULT_FILE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_FILE_NAME_LEN: usize = 128;

pub(crate) struct RemoteAnalyzer {
    agent: Agent,
    base_url: String,
    authorization: String,
}

pub(crate) struct RemoteJob<'a> {
    pub file_hash: &'a str,
    pub audio_path: &'a Path,
    pub lyrics_path: Option<&'a Path>,
    pub cache_dir: &'a Path,
    pub settings: &'a serde_json::Value,
}

pub(crate) enum RemoteOutcome {
    Done,
    Cancelled,
}

#[derive(Deserialize)]
struct CreatedJob {
    job_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum JobState {
    Created,
    Queued,
    Running,
    Done,
    Error,
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
struct JobStatus {
    state: JobState,
    #[serde(default)]
    pct: u32,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    files: Vec<ResultFile>,
}

#[derive(Deserialize)]
struct ResultFile {
    name: String,
    size: u64,
}

fn remote_error(stage: &str, error: impl std::fmt::Display) -> NightingaleError {
    NightingaleError::Other(format!("remote analyzer {stage}: {error}"))
}

fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_FILE_NAME_LEN
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'#' | b'-'))
}

/// A cache file the remote pipeline may produce for `file_hash`.
fn is_result_name(file_hash: &str, name: &str) -> bool {
    is_safe_file_name(name)
        && name
            .strip_prefix(file_hash)
            .is_some_and(|rest| rest.starts_with('_'))
        && (name.ends_with(".mp3") || name.ends_with(".json"))
}

/// Cache files worth sending along so the remote pipeline can skip work that
/// is already done: the transcript and the original-tempo stems.
fn reusable_cache_files(cache_dir: &Path, file_hash: &str) -> Vec<PathBuf> {
    let transcript = format!("{file_hash}_transcript.json");
    let vocals = format!("{file_hash}_vocals_");
    let instrumental = format!("{file_hash}_instrumental_");
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return Vec::new();
    };

    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return false;
            };
            let is_stem = (name.starts_with(&vocals) || name.starts_with(&instrumental))
                && name.ends_with("_1.0.mp3");
            is_result_name(file_hash, name) && (name == transcript || is_stem)
        })
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .collect()
}

fn source_upload_name(audio_path: &Path) -> String {
    let extension = audio_path
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| ext.len() <= 8 && ext.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or("bin");
    format!("source.{extension}")
}

impl RemoteAnalyzer {
    /// The remote analyzer configured through the environment, if any.
    pub(crate) fn from_env() -> Option<Self> {
        let url = std::env::var(URL_ENV).ok()?;
        let base_url = url.trim().trim_end_matches('/');
        if base_url.is_empty() {
            return None;
        }
        if !base_url.starts_with("https://") {
            warn!("[analyzer] {URL_ENV} must be an https:// URL; analyzing locally");
            return None;
        }
        let token = std::env::var(TOKEN_ENV).unwrap_or_default();
        let token = token.trim();
        if token.is_empty() {
            warn!("[analyzer] {URL_ENV} is set without {TOKEN_ENV}; analyzing locally");
            return None;
        }

        let config = Agent::config_builder()
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(RESPONSE_TIMEOUT))
            .build();
        Some(Self {
            agent: Agent::new_with_config(config),
            base_url: base_url.to_string(),
            authorization: format!("Bearer {token}"),
        })
    }

    /// Runs one analysis remotely and stores its results in `job.cache_dir`.
    /// `is_cancelled` is polled between steps; an error leaves the cache as it
    /// was so the caller can fall back to the local analyzer.
    pub(crate) fn analyze(
        &self,
        job: &RemoteJob<'_>,
        on_progress: &mut dyn FnMut(u32, &str),
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<RemoteOutcome, NightingaleError> {
        let created: CreatedJob = self
            .agent
            .post(format!("{}/jobs", self.base_url))
            .header("Authorization", &self.authorization)
            .send_json(job.settings)
            .map_err(|e| remote_error("create job", e))?
            .body_mut()
            .read_json()
            .map_err(|e| remote_error("create job", e))?;
        let job_id = created.job_id;
        if job_id.len() != 32 || !job_id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(remote_error("create job", "unexpected job id"));
        }

        let outcome = self.run_job(&job_id, job, on_progress, is_cancelled);
        if let Err(error) = self
            .agent
            .delete(self.job_url(&job_id))
            .header("Authorization", &self.authorization)
            .call()
        {
            warn!("[analyzer] Failed to delete remote job: {error}");
        }
        outcome
    }

    fn run_job(
        &self,
        job_id: &str,
        job: &RemoteJob<'_>,
        on_progress: &mut dyn FnMut(u32, &str),
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<RemoteOutcome, NightingaleError> {
        on_progress(1, "Uploading song to the remote analyzer...");
        self.upload(
            job_id,
            "input",
            &source_upload_name(job.audio_path),
            job.audio_path,
        )?;
        if let Some(lyrics_path) = job.lyrics_path {
            self.upload(job_id, "input", "lyrics.json", lyrics_path)?;
        }
        for path in reusable_cache_files(job.cache_dir, job.file_hash) {
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                self.upload(job_id, "cache", name, &path)?;
            }
        }
        if is_cancelled() {
            return Ok(RemoteOutcome::Cancelled);
        }

        self.agent
            .post(format!("{}/start", self.job_url(job_id)))
            .header("Authorization", &self.authorization)
            .send_empty()
            .map_err(|e| remote_error("start job", e))?;

        let files = match self.wait_for_results(job_id, on_progress, is_cancelled)? {
            Some(files) => files,
            None => return Ok(RemoteOutcome::Cancelled),
        };
        self.download_results(job_id, job, &files)?;
        Ok(RemoteOutcome::Done)
    }

    fn job_url(&self, job_id: &str) -> String {
        format!("{}/jobs/{job_id}", self.base_url)
    }

    fn file_url(&self, job_id: &str, kind: &str, name: &str) -> String {
        format!(
            "{}/{kind}/{}",
            self.job_url(job_id),
            urlencoding::encode(name)
        )
    }

    fn upload(
        &self,
        job_id: &str,
        kind: &str,
        name: &str,
        path: &Path,
    ) -> Result<(), NightingaleError> {
        let file = File::open(path)?;
        self.agent
            .put(self.file_url(job_id, kind, name))
            .header("Authorization", &self.authorization)
            .content_type("application/octet-stream")
            .send(file)
            .map_err(|e| remote_error("upload", e))?;
        Ok(())
    }

    fn status(&self, job_id: &str) -> Result<JobStatus, ureq::Error> {
        self.agent
            .get(self.job_url(job_id))
            .header("Authorization", &self.authorization)
            .call()?
            .body_mut()
            .read_json()
    }

    /// Polls until the job finishes. Returns `None` when cancelled.
    fn wait_for_results(
        &self,
        job_id: &str,
        on_progress: &mut dyn FnMut(u32, &str),
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<Option<Vec<ResultFile>>, NightingaleError> {
        let deadline = Instant::now() + JOB_TIMEOUT;
        let mut failures = 0;
        let mut last_report = (0, String::new());

        loop {
            if is_cancelled() {
                return Ok(None);
            }
            if Instant::now() > deadline {
                return Err(remote_error("wait", "timed out"));
            }

            let status = match self.status(job_id) {
                Ok(status) => {
                    failures = 0;
                    status
                }
                Err(error) => {
                    failures += 1;
                    if failures >= MAX_POLL_FAILURES {
                        return Err(remote_error("status", error));
                    }
                    std::thread::sleep(POLL_INTERVAL);
                    continue;
                }
            };

            match status.state {
                JobState::Done => return Ok(Some(status.files)),
                JobState::Error => return Err(remote_error("job failed", status.msg)),
                JobState::Unknown => return Err(remote_error("status", "unexpected job state")),
                JobState::Created | JobState::Queued | JobState::Running => {}
            }

            let report = (status.pct.min(100), status.msg);
            if report != last_report {
                on_progress(report.0, &report.1);
                last_report = report;
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    }

    /// Downloads every result beside its final name first, then moves them into
    /// place together so a failed download never leaves a partial analysis.
    fn download_results(
        &self,
        job_id: &str,
        job: &RemoteJob<'_>,
        files: &[ResultFile],
    ) -> Result<(), NightingaleError> {
        if files.len() > MAX_RESULT_FILES {
            return Err(remote_error("download", "too many result files"));
        }
        for file in files {
            if !is_result_name(job.file_hash, &file.name) || file.size > MAX_RESULT_FILE_BYTES {
                return Err(remote_error("download", "unexpected result file"));
            }
        }

        let mut staged = Vec::with_capacity(files.len());
        let downloaded = files.iter().try_for_each(|file| {
            let partial = job.cache_dir.join(format!(".{}.part", file.name));
            staged.push((partial.clone(), job.cache_dir.join(&file.name)));
            self.download(job_id, file, &partial)
        });

        // The transcript marks a song as analyzed, so it lands last.
        staged.sort_by_key(|(_, target)| target.extension().is_some_and(|ext| ext == "json"));
        let moved = downloaded.and_then(|()| {
            staged.iter().try_for_each(|(partial, target)| {
                std::fs::rename(partial, target).map_err(NightingaleError::from)
            })
        });
        if moved.is_err() {
            for (partial, _) in &staged {
                let _ = std::fs::remove_file(partial);
            }
        }
        moved
    }

    fn download(
        &self,
        job_id: &str,
        file: &ResultFile,
        partial: &Path,
    ) -> Result<(), NightingaleError> {
        let mut response = self
            .agent
            .get(self.file_url(job_id, "cache", &file.name))
            .header("Authorization", &self.authorization)
            .call()
            .map_err(|e| remote_error("download", e))?;
        let mut reader = response
            .body_mut()
            .with_config()
            .limit(MAX_RESULT_FILE_BYTES)
            .reader();
        let mut out = File::create(partial)?;
        let written =
            std::io::copy(&mut reader, &mut out).map_err(|e| remote_error("download", e))?;
        if written != file.size {
            return Err(remote_error("download", "result file size mismatch"));
        }
        Ok(())
    }
}
