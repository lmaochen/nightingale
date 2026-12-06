use std::{
    ffi::OsString,
    io::{BufRead, BufReader, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Stdio},
    sync::{Mutex, PoisonError, mpsc},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

use super::{LookupResult, SongRequestError};
use crate::{
    cache::{default_nightingale_dir, vendor_dir},
    vendor::{ffmpeg_path, silent_command, uv_path},
};

const WORKER_PY: &str = include_str!("../../song_requests/request_worker.py");
const PYTHON_VERSION: &str = "3.12";
const PACKAGES: &[&str] = &[
    "spotdl==4.6.0",
    "deno==2.9.8",
    "bgutil-ytdlp-pot-provider==2.0.2",
];
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(120);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_LINE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_ERROR_CHARS: usize = 300;
const YOUTUBE_COOKIES_FILE: &str = "youtube-cookies.txt";

static INSTALL_LOCK: Mutex<()> = Mutex::new(());

/// One long-running worker answers every lookup, so a search skips Python
/// start-up and Spotify sign-in. Lookups take turns on this lock. The worker
/// is replaced after any failure and exits when its stdin closes.
static LOOKUP_WORKER: Mutex<Option<LookupWorker>> = Mutex::new(None);

pub(super) enum DownloadStage {
    Matching,
    Downloading,
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum DownloadEvent {
    Stage { stage: String },
    Done { file: String },
    Error { message: String },
}

#[derive(Deserialize)]
struct WorkerError {
    message: String,
}

fn runtime_dir() -> PathBuf {
    vendor_dir().join("song-requests")
}

fn venv_dir() -> PathBuf {
    runtime_dir().join("venv")
}

fn venv_bin_dir() -> PathBuf {
    if cfg!(windows) {
        venv_dir().join("Scripts")
    } else {
        venv_dir().join("bin")
    }
}

fn venv_python() -> PathBuf {
    venv_bin_dir().join(if cfg!(windows) {
        "python.exe"
    } else {
        "python"
    })
}

fn youtube_cookies() -> PathBuf {
    default_nightingale_dir().join(YOUTUBE_COOKIES_FILE)
}

fn worker_script() -> PathBuf {
    runtime_dir().join("request_worker.py")
}

fn ready_marker() -> PathBuf {
    runtime_dir().join(".ready")
}

fn runtime_fingerprint() -> String {
    format!("python {PYTHON_VERSION}; {}", PACKAGES.join(" "))
}

/// Install the spotDL runtime on first use and keep the worker script current.
pub(super) fn ensure_ready() -> Result<(), SongRequestError> {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(PoisonError::into_inner);

    if !uv_path().is_file() || !ffmpeg_path().is_file() {
        return Err(SongRequestError::Unavailable(
            "Finish Nightingale's setup before requesting songs".to_string(),
        ));
    }

    let installed = std::fs::read_to_string(ready_marker()).unwrap_or_default();
    if installed != runtime_fingerprint() || !venv_python().is_file() {
        install()?;
    }

    let current = std::fs::read_to_string(worker_script()).unwrap_or_default();
    if current != WORKER_PY {
        std::fs::write(worker_script(), WORKER_PY).map_err(|e| {
            SongRequestError::Failed(format!("Could not write the request worker: {e}"))
        })?;
    }
    Ok(())
}

fn install() -> Result<(), SongRequestError> {
    let dir = runtime_dir();
    let _ = std::fs::remove_file(ready_marker());
    if venv_dir().exists() {
        std::fs::remove_dir_all(venv_dir()).map_err(|e| {
            SongRequestError::Failed(format!("Could not reset the downloader runtime: {e}"))
        })?;
    }
    std::fs::create_dir_all(&dir).map_err(|e| {
        SongRequestError::Failed(format!("Could not create the downloader runtime: {e}"))
    })?;

    run_uv(
        silent_command(uv_path())
            .args(["venv", "--python", PYTHON_VERSION])
            .args(["--python-preference", "only-managed"])
            .arg(venv_dir())
            .env("UV_PYTHON_INSTALL_DIR", dir.join("python")),
        "create the downloader runtime",
    )?;
    run_uv(
        silent_command(uv_path())
            .args(["pip", "install", "--python"])
            .arg(venv_python())
            .args(PACKAGES),
        "install spotDL",
    )?;

    std::fs::write(ready_marker(), runtime_fingerprint()).map_err(|e| {
        SongRequestError::Failed(format!("Could not finish the downloader install: {e}"))
    })
}

fn run_uv(command: &mut std::process::Command, action: &str) -> Result<(), SongRequestError> {
    let output = command
        .stdin(Stdio::null())
        .output()
        .map_err(|e| SongRequestError::Failed(format!("Could not {action}: {e}")))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let detail = stderr.lines().rev().find(|line| !line.trim().is_empty());
    Err(SongRequestError::Failed(format!(
        "Could not {action}: {}",
        truncate(detail.unwrap_or("unknown error"))
    )))
}

fn truncate(text: &str) -> String {
    text.trim().chars().take(MAX_ERROR_CHARS).collect()
}

fn worker_command(args: &[OsString], stdin: Stdio) -> Result<Child, SongRequestError> {
    let mut path = vec![venv_bin_dir()];
    if let Some(existing) = std::env::var_os("PATH") {
        path.extend(std::env::split_paths(&existing));
    }
    let path = std::env::join_paths(path)
        .map_err(|e| SongRequestError::Failed(format!("Could not start the downloader: {e}")))?;

    silent_command(venv_python())
        .arg("-I")
        .arg(worker_script())
        .args(args)
        .env("PATH", path)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| SongRequestError::Failed(format!("Could not start the downloader: {e}")))
}

/// Forward each non-empty stdout line until the worker closes it. Lines
/// longer than [`MAX_LINE_BYTES`] end the stream.
fn spawn_line_reader(stdout: ChildStdout) -> (mpsc::Receiver<String>, std::thread::JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel::<String>();
    let reader = std::thread::spawn(move || {
        let mut lines = BufReader::new(stdout);
        loop {
            let mut buffer = Vec::new();
            let read = (&mut lines)
                .take(MAX_LINE_BYTES)
                .read_until(b'\n', &mut buffer);
            match read {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if buffer.last() != Some(&b'\n') && buffer.len() as u64 >= MAX_LINE_BYTES {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buffer).trim().to_string();
                    if !line.is_empty() && sender.send(line).is_err() {
                        break;
                    }
                }
            }
        }
    });
    (receiver, reader)
}

/// Run the worker and hand each stdout line to `on_line` until it exits or
/// `timeout` passes.
fn run_worker(
    args: &[OsString],
    timeout: Duration,
    mut on_line: impl FnMut(&str),
) -> Result<bool, SongRequestError> {
    let mut child = worker_command(args, Stdio::null())?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return Err(SongRequestError::Failed(
            "Could not read the downloader output".to_string(),
        ));
    };
    let (receiver, reader) = spawn_line_reader(stdout);

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            timed_out = true;
            break;
        }
        match receiver.recv_timeout(remaining.min(Duration::from_millis(500))) {
            Ok(line) => on_line(&line),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if timed_out {
        let _ = child.kill();
    }
    let status = child.wait();
    let _ = reader.join();
    while let Ok(line) = receiver.try_recv() {
        on_line(&line);
    }

    if timed_out {
        return Err(SongRequestError::Failed(
            "The downloader took too long".to_string(),
        ));
    }
    let status =
        status.map_err(|e| SongRequestError::Failed(format!("The downloader stopped: {e}")))?;
    Ok(status.success())
}

#[derive(Serialize)]
#[serde(untagged)]
enum WorkerRequest<'a> {
    Lookup { query: &'a str, limit: usize },
    Details { track_id: &'a str },
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum DetailsAnswer {
    Details { song: serde_json::Value },
}

struct LookupWorker {
    child: Child,
    stdin: ChildStdin,
    lines: mpsc::Receiver<String>,
}

impl LookupWorker {
    fn start() -> Result<Self, SongRequestError> {
        let args: Vec<OsString> = vec![
            "serve".into(),
            "--ffmpeg".into(),
            ffmpeg_path().into_os_string(),
            "--cookies".into(),
            youtube_cookies().into_os_string(),
        ];
        let mut child = worker_command(&args, Stdio::piped())?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(SongRequestError::Failed(
                "Could not talk to the lookup worker".to_string(),
            ));
        };
        let (lines, _reader) = spawn_line_reader(stdout);
        Ok(Self {
            child,
            stdin,
            lines,
        })
    }

    fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn ask(&mut self, request: &WorkerRequest<'_>) -> Result<String, SongRequestError> {
        let stopped = || SongRequestError::Failed("The lookup worker stopped".to_string());
        let request = serde_json::to_string(request)
            .map_err(|e| SongRequestError::Failed(format!("Could not send the lookup: {e}")))?;
        writeln!(self.stdin, "{request}")
            .and_then(|()| self.stdin.flush())
            .map_err(|_| stopped())?;

        self.lines
            .recv_timeout(LOOKUP_TIMEOUT)
            .map_err(|e| match e {
                mpsc::RecvTimeoutError::Timeout => {
                    SongRequestError::Failed("The lookup took too long".to_string())
                }
                mpsc::RecvTimeoutError::Disconnected => stopped(),
            })
    }
}

fn worker_failure(line: &str) -> String {
    serde_json::from_str::<WorkerError>(line).map_or_else(
        |_| "unexpected answer".to_string(),
        |e| truncate(&e.message),
    )
}

impl Drop for LookupWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Send one request to the shared lookup worker, starting it when needed.
fn ask_lookup_worker(request: &WorkerRequest<'_>) -> Result<String, SongRequestError> {
    let mut slot = LOOKUP_WORKER.lock().unwrap_or_else(PoisonError::into_inner);
    if slot.as_mut().is_some_and(|worker| !worker.is_running()) {
        *slot = None;
    }
    let worker = match slot.as_mut() {
        Some(worker) => worker,
        None => slot.insert(LookupWorker::start()?),
    };
    let answer = worker.ask(request);
    if answer.is_err() {
        *slot = None;
    }
    answer
}

pub(super) fn lookup(query: &str, limit: usize) -> Result<LookupResult, SongRequestError> {
    let line = ask_lookup_worker(&WorkerRequest::Lookup { query, limit })?;
    serde_json::from_str::<LookupResult>(&line)
        .map_err(|_| SongRequestError::Failed(format!("Lookup failed: {}", worker_failure(&line))))
}

/// Fetch the Spotify details a download needs through the warm lookup
/// worker, so each download skips its own Spotify sign-in.
fn track_details(track_id: &str) -> Result<String, SongRequestError> {
    let line = ask_lookup_worker(&WorkerRequest::Details { track_id })?;
    let Ok(DetailsAnswer::Details { song }) = serde_json::from_str::<DetailsAnswer>(&line) else {
        return Err(SongRequestError::Failed(format!(
            "Could not get the song details: {}",
            worker_failure(&line)
        )));
    };
    if song.get("song_id").and_then(serde_json::Value::as_str) != Some(track_id) {
        return Err(SongRequestError::Failed(
            "Spotify returned details for another song".to_string(),
        ));
    }
    Ok(song.to_string())
}

pub(super) fn download(
    track_id: &str,
    out_dir: &Path,
    video: bool,
    mut on_stage: impl FnMut(DownloadStage),
) -> Result<String, SongRequestError> {
    let details = track_details(track_id)?;
    let mut args: Vec<OsString> = vec![
        "download".into(),
        "--song".into(),
        details.into(),
        "--out-dir".into(),
        out_dir.as_os_str().to_owned(),
        "--ffmpeg".into(),
        ffmpeg_path().into_os_string(),
    ];
    if video {
        args.push("--video".into());
    }
    let cookies = youtube_cookies();
    if cookies.is_file() {
        args.push("--cookies".into());
        args.push(cookies.into_os_string());
    }

    let mut file = None;
    let mut error = None;
    let succeeded = run_worker(&args, DOWNLOAD_TIMEOUT, |line| {
        match serde_json::from_str::<DownloadEvent>(line) {
            Ok(DownloadEvent::Stage { stage }) if stage == "downloading" => {
                on_stage(DownloadStage::Downloading);
            }
            Ok(DownloadEvent::Stage { .. }) => on_stage(DownloadStage::Matching),
            Ok(DownloadEvent::Done { file: name }) => file = Some(name),
            Ok(DownloadEvent::Error { message }) => error = Some(truncate(&message)),
            Err(_) => {}
        }
    })?;

    if let Some(message) = error {
        return Err(SongRequestError::Failed(message));
    }
    let name = file
        .filter(|_| succeeded)
        .ok_or_else(|| SongRequestError::Failed("The download did not finish".to_string()))?;
    let relative = Path::new(&name);
    let inside_out_dir = !relative.as_os_str().is_empty()
        && relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)));
    if !inside_out_dir || !out_dir.join(relative).is_file() {
        return Err(SongRequestError::Failed(
            "The downloaded file is missing".to_string(),
        ));
    }
    Ok(name)
}
