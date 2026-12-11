//! Song requests: look songs, albums, playlists, and artists up on Spotify
//! and download them into the local library folder through the managed
//! spotDL runtime. Both the host and karaoke guests feed one shared queue.

mod index;
mod pending;
mod runtime;
mod watch;

use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tracing::warn;

pub use watch::{WatchedPlaylist, WatchedPlaylistView};

use crate::{
    analyzer,
    cache::CacheDir,
    config::{AppConfig, GuestListLimit, LibrarySource},
    eta::{RecentDurations, RunningJob, finish_times},
    library_db, scanner,
};

const MAX_QUERY_CHARS: usize = 500;
const HOST_LOOKUP_LIMIT: usize = 500;
const MAX_TEXT_CHARS: usize = 300;
const MAX_ARTISTS: usize = 10;
const MAX_ACTIVE_JOBS: usize = 1000;
const FINISHED_HISTORY: usize = 50;
const PARALLEL_DOWNLOADS: usize = 3;
const REQUESTS_FOLDER: &str = "Requests";

#[derive(Debug)]
pub enum SongRequestError {
    Invalid(String),
    Unavailable(String),
    Failed(String),
}

impl std::fmt::Display for SongRequestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Unavailable(message) | Self::Failed(message) => {
                formatter.write_str(message)
            }
        }
    }
}

impl std::error::Error for SongRequestError {}

/// Who placed a request. Guests are bound by the configured list limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Requester {
    Host,
    Guest,
}

/// A Spotify track as shown to the requester. `id` is the opaque Spotify
/// track id; the other fields are display metadata only.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestTrack {
    pub id: String,
    pub title: String,
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
}

impl RequestTrack {
    fn validated(self) -> Result<Self, SongRequestError> {
        if !is_spotify_id(&self.id) {
            return Err(SongRequestError::Invalid("Invalid track id".to_string()));
        }
        Ok(Self {
            id: self.id,
            title: bounded(&self.title),
            artists: self
                .artists
                .iter()
                .map(|artist| bounded(artist))
                .filter(|artist| !artist.is_empty())
                .take(MAX_ARTISTS)
                .collect(),
            album: self
                .album
                .as_deref()
                .map(bounded)
                .filter(|album| !album.is_empty()),
            duration_ms: self.duration_ms,
        })
    }
}

/// Spotify track, album and playlist ids: 22 base-62 characters.
fn is_spotify_id(id: &str) -> bool {
    id.len() == 22 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn bounded(text: &str) -> String {
    text.trim().chars().take(MAX_TEXT_CHARS).collect()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookupKind {
    Search,
    Track,
    Album,
    Playlist,
    Artist,
}

/// Lookup output. `total` counts every track in the list; `tracks` may be
/// shorter when the requester's limit applies.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookupResult {
    pub kind: LookupKind,
    /// The Spotify id of the looked-up album, playlist, or artist.
    #[serde(default)]
    pub id: Option<String>,
    pub title: Option<String>,
    pub total: usize,
    pub tracks: Vec<RequestTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RequestStatus {
    Queued,
    Preparing,
    Matching,
    Downloading,
    Done { file_name: String },
    Failed { message: String },
}

impl RequestStatus {
    fn is_finished(&self) -> bool {
        matches!(self, Self::Done { .. } | Self::Failed { .. })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RequestJob {
    pub id: String,
    pub track: RequestTrack,
    pub requester: Requester,
    pub status: RequestStatus,
    /// Estimated seconds until this request is in the library.
    pub eta_seconds: Option<u64>,
    #[serde(skip)]
    download_started: Option<Instant>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SongRequestSnapshot {
    pub jobs: Vec<RequestJob>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct EnqueueOutcome {
    pub added: usize,
    pub skipped: usize,
}

#[derive(Default)]
struct QueueState {
    jobs: VecDeque<RequestJob>,
    next_id: u64,
    workers: usize,
    downloaded_since_idle: bool,
    recent: RecentDurations,
}

enum NextJob {
    Run(Box<RequestJob>),
    /// No queued job is left; the last worker to stop rescans the library
    /// when anything was downloaded since the queue was last idle.
    Stop {
        rescan: bool,
    },
}

/// Shared download queue and watched playlists. Clones refer to the same
/// queue.
#[derive(Clone, Default)]
pub struct SongRequestQueue {
    state: Arc<Mutex<QueueState>>,
    watcher: watch::PlaylistWatcher,
}

impl SongRequestQueue {
    fn lock(&self) -> MutexGuard<'_, QueueState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn snapshot(&self) -> SongRequestSnapshot {
        let state = self.lock();
        let mut jobs: Vec<RequestJob> = state.jobs.iter().cloned().collect();
        let running: Vec<usize> = (0..jobs.len())
            .filter(|&index| {
                matches!(
                    jobs[index].status,
                    RequestStatus::Preparing | RequestStatus::Matching | RequestStatus::Downloading
                )
            })
            .collect();
        let queued: Vec<usize> = (0..jobs.len())
            .filter(|&index| matches!(jobs[index].status, RequestStatus::Queued))
            .collect();
        let running_jobs: Vec<RunningJob> = running
            .iter()
            .map(|&index| RunningJob {
                elapsed: jobs[index]
                    .download_started
                    .map_or(Duration::ZERO, |started| started.elapsed()),
                progress: None,
            })
            .collect();
        let (running_left, queued_left) = finish_times(
            &state.recent,
            &running_jobs,
            queued.len(),
            PARALLEL_DOWNLOADS,
        );
        drop(state);

        for (index, left) in running
            .into_iter()
            .zip(running_left)
            .chain(queued.into_iter().zip(queued_left))
        {
            jobs[index].eta_seconds = left;
        }
        SongRequestSnapshot { jobs }
    }

    pub fn clear_finished(&self) {
        self.lock().jobs.retain(|job| !job.status.is_finished());
    }

    pub fn enqueue(
        &self,
        tracks: Vec<RequestTrack>,
        requester: Requester,
    ) -> Result<EnqueueOutcome, SongRequestError> {
        let config = AppConfig::load();
        requests_dir(&config)?;

        let mut tracks = tracks
            .into_iter()
            .map(RequestTrack::validated)
            .collect::<Result<Vec<_>, _>>()?;
        if tracks.is_empty() {
            return Ok(EnqueueOutcome {
                added: 0,
                skipped: 0,
            });
        }
        let requested = tracks.len();
        if requester == Requester::Guest {
            match config.song_request_guest_list_limit() {
                GuestListLimit::SongsOnly if tracks.len() > 1 => {
                    return Err(SongRequestError::Invalid(
                        "Guests can only add one song at a time".to_string(),
                    ));
                }
                GuestListLimit::Capped { tracks: cap } => tracks.truncate(cap as usize),
                GuestListLimit::SongsOnly | GuestListLimit::Unlimited => {}
            }
        }

        let mut state = self.lock();
        let active = state
            .jobs
            .iter()
            .filter(|job| !job.status.is_finished())
            .count();
        let mut added = 0;
        for track in tracks {
            let already_present = state.jobs.iter().any(|job| {
                job.track.id == track.id && !matches!(job.status, RequestStatus::Failed { .. })
            });
            if already_present || active + added >= MAX_ACTIVE_JOBS {
                continue;
            }
            state.jobs.retain(|job| job.track.id != track.id);
            state.next_id += 1;
            let id = format!("r{}", state.next_id);
            state.jobs.push_back(RequestJob {
                id,
                track,
                requester,
                status: RequestStatus::Queued,
                eta_seconds: None,
                download_started: None,
            });
            added += 1;
        }
        trim_history(&mut state.jobs);
        if added > 0 {
            pending::save(state.jobs.iter());
        }
        self.start_workers(state);

        Ok(EnqueueOutcome {
            added,
            skipped: requested - added,
        })
    }

    pub fn watched_playlists(&self) -> Vec<WatchedPlaylistView> {
        self.watcher.list()
    }

    /// Watch a Spotify playlist link and check it right away.
    pub fn watch_playlist(&self, link: &str) -> Result<WatchedPlaylistView, SongRequestError> {
        self.watcher.watch(self, link)
    }

    pub fn unwatch_playlist(&self, id: &str) {
        self.watcher.unwatch(id);
    }

    /// Check a watched playlist for new songs now.
    pub fn check_watched_playlist(&self, id: &str) -> Result<(), SongRequestError> {
        self.watcher.check_in_background(self, id)
    }

    /// A queue holding the requests that were unfinished at the last shutdown,
    /// with their downloads restarted, and the watched playlists scheduled.
    pub fn restore() -> Self {
        let mut queue = Self::default();
        queue.watcher = watch::PlaylistWatcher::start(queue.clone());
        let mut state = queue.lock();
        for request in pending::load() {
            if state
                .jobs
                .iter()
                .any(|job| job.track.id == request.track.id)
            {
                continue;
            }
            state.next_id += 1;
            let id = format!("r{}", state.next_id);
            state.jobs.push_back(RequestJob {
                id,
                track: request.track,
                requester: request.requester,
                status: RequestStatus::Queued,
                eta_seconds: None,
                download_started: None,
            });
        }
        queue.start_workers(state);
        queue
    }

    fn start_workers(&self, mut state: MutexGuard<'_, QueueState>) {
        let queued = state
            .jobs
            .iter()
            .filter(|job| matches!(job.status, RequestStatus::Queued))
            .count();
        let wanted = queued.min(PARALLEL_DOWNLOADS.saturating_sub(state.workers));
        state.workers += wanted;
        drop(state);
        for _ in 0..wanted {
            let queue = self.clone();
            std::thread::spawn(move || queue.run_worker());
        }
    }

    fn set_status(&self, job_id: &str, status: RequestStatus) {
        let mut state = self.lock();
        let finished = status.is_finished();
        if let Some(job) = state.jobs.iter_mut().find(|job| job.id == job_id) {
            job.status = status;
        }
        if finished {
            pending::save(state.jobs.iter());
        }
    }

    fn next_job(&self) -> NextJob {
        let mut state = self.lock();
        let next = state
            .jobs
            .iter_mut()
            .find(|job| matches!(job.status, RequestStatus::Queued));
        if let Some(job) = next {
            job.status = RequestStatus::Preparing;
            return NextJob::Run(Box::new(job.clone()));
        }
        state.workers = state.workers.saturating_sub(1);
        let rescan = state.workers == 0 && std::mem::take(&mut state.downloaded_since_idle);
        NextJob::Stop { rescan }
    }

    fn run_worker(&self) {
        let rescan = loop {
            let job = match self.next_job() {
                NextJob::Run(job) => job,
                NextJob::Stop { rescan } => break rescan,
            };
            let status = match self.process(&job) {
                Ok(file_name) => {
                    self.lock().downloaded_since_idle = true;
                    scanner::start_scan_if_idle();
                    RequestStatus::Done { file_name }
                }
                Err(error) => {
                    warn!("[song-requests] download failed: {error}");
                    RequestStatus::Failed {
                        message: error.to_string(),
                    }
                }
            };
            self.set_status(&job.id, status);
        };
        if rescan {
            scanner::start_scan();
        }
    }

    fn process(&self, job: &RequestJob) -> Result<String, SongRequestError> {
        let config = AppConfig::load();
        let out_dir = requests_dir(&config)?;
        if let Some(existing) = index::existing(&out_dir, &job.track.id) {
            return Ok(existing);
        }
        runtime::ensure_ready()?;
        self.set_status(&job.id, RequestStatus::Matching);
        let started = Instant::now();
        if let Some(entry) = self.lock().jobs.iter_mut().find(|entry| entry.id == job.id) {
            entry.download_started = Some(started);
        }
        let file = runtime::download(
            &job.track.id,
            &out_dir,
            config.song_request_videos(),
            |stage| match stage {
                runtime::DownloadStage::Matching => {
                    self.set_status(&job.id, RequestStatus::Matching);
                }
                runtime::DownloadStage::Downloading => {
                    self.set_status(&job.id, RequestStatus::Downloading);
                }
            },
        )?;
        self.lock().recent.record(started.elapsed());
        index::record(&out_dir, &job.track.id, &file);
        Ok(file)
    }
}

fn trim_history(jobs: &mut VecDeque<RequestJob>) {
    let mut finished = jobs.iter().filter(|job| job.status.is_finished()).count();
    while finished > FINISHED_HISTORY {
        let Some(index) = jobs.iter().position(|job| job.status.is_finished()) else {
            break;
        };
        jobs.remove(index);
        finished -= 1;
    }
}

/// Delete a downloaded song for good: its file in the Requests folder, its
/// generated analysis and its library entry. Songs elsewhere in the library
/// are never touched.
pub fn delete_download(file_hash: &str) -> Result<(), SongRequestError> {
    let failed = |message: &str| SongRequestError::Failed(message.to_string());
    let dir = requests_dir(&AppConfig::load())?;
    let song = library_db::load_song_by_hash(file_hash)
        .ok()
        .flatten()
        .ok_or_else(|| SongRequestError::Invalid("Song not found".to_string()))?;
    let root = dir
        .canonicalize()
        .map_err(|_| failed("The Requests folder is missing"))?;
    let file = song
        .path
        .canonicalize()
        .map_err(|_| failed("The song file is missing"))?;
    let relative = file.strip_prefix(&root).map_err(|_| {
        SongRequestError::Invalid("Only songs in the Requests folder can be deleted".to_string())
    })?;
    if !file.is_file() {
        return Err(failed("The song file is missing"));
    }
    if analyzer::is_analysis_busy(file_hash) {
        return Err(SongRequestError::Invalid(
            "Cancel the song's analysis before deleting it".to_string(),
        ));
    }

    std::fs::remove_file(&file).map_err(|_| failed("Could not delete the song file"))?;
    index::forget(&dir, relative);
    let mut folder = file.parent();
    while let Some(parent) = folder.filter(|parent| *parent != root && parent.starts_with(&root)) {
        if std::fs::remove_dir(parent).is_err() {
            break;
        }
        folder = parent.parent();
    }

    CacheDir::new().delete_song_cache(file_hash);
    let _ = library_db::analysis_queue_delete(file_hash);
    library_db::delete_song_by_hash(file_hash)
        .map_err(|_| failed("Could not remove the song from the library"))
}

fn requests_dir(config: &AppConfig) -> Result<PathBuf, SongRequestError> {
    config
        .library_sources
        .iter()
        .find_map(|entry| match &entry.source {
            LibrarySource::Folder { path } => Some(path.join(REQUESTS_FOLDER)),
            _ => None,
        })
        .ok_or_else(|| {
            SongRequestError::Unavailable("Song requests need a local folder library".to_string())
        })
}

/// Resolve search text or a Spotify link into tracks. Guests only see as
/// many list tracks as they are allowed to add.
pub fn lookup(query: &str, requester: Requester) -> Result<LookupResult, SongRequestError> {
    let query = query.trim();
    if query.is_empty() {
        return Err(SongRequestError::Invalid(
            "Enter a song or a link".to_string(),
        ));
    }
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(SongRequestError::Invalid("Search is too long".to_string()));
    }

    let guest_limit = match requester {
        Requester::Host => GuestListLimit::Unlimited,
        Requester::Guest => AppConfig::load().song_request_guest_list_limit(),
    };
    let list_limit = match guest_limit {
        GuestListLimit::SongsOnly => 1,
        GuestListLimit::Capped { tracks } => (tracks as usize).clamp(1, HOST_LOOKUP_LIMIT),
        GuestListLimit::Unlimited => HOST_LOOKUP_LIMIT,
    };

    runtime::ensure_ready()?;
    let mut result = runtime::lookup(query, list_limit)?;
    let is_list = matches!(
        result.kind,
        LookupKind::Album | LookupKind::Playlist | LookupKind::Artist
    );
    if is_list && matches!(guest_limit, GuestListLimit::SongsOnly) {
        return Err(SongRequestError::Invalid(
            "Guests can only add single songs".to_string(),
        ));
    }
    result.id = result.id.filter(|id| is_list && is_spotify_id(id));
    let take = if is_list { list_limit } else { usize::MAX };
    result.tracks = result
        .tracks
        .into_iter()
        .filter_map(|track| track.validated().ok())
        .take(take)
        .collect();
    Ok(result)
}
