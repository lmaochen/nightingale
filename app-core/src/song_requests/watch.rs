//! Watched Spotify playlists. Each one is checked every few hours, and the
//! songs that are not downloaded yet are queued as host requests. Songs that
//! leave a playlist keep their files.

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tracing::warn;

use super::{
    LookupKind, Requester, SongRequestError, SongRequestQueue, index, is_spotify_id, lookup,
    requests_dir,
};
use crate::{cache::default_nightingale_dir, config::AppConfig};

const WATCH_FILE: &str = "song-request-watches.json";
const WATCH_VERSION: u32 = 1;
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const SCHEDULER_TICK: Duration = Duration::from_secs(5 * 60);
const MAX_WATCHES: usize = 100;
const MAX_ERROR_CHARS: usize = 300;

/// A watched playlist. `id` is the opaque Spotify playlist id; `title` is
/// display text from the last check.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchedPlaylist {
    pub id: String,
    pub title: Option<String>,
    /// Unix seconds of the last finished check.
    pub last_checked: Option<u64>,
    /// Songs queued by the last check.
    pub last_added: usize,
    pub last_error: Option<String>,
}

/// A watched playlist as shown to the host.
#[derive(Debug, Clone, Serialize)]
pub struct WatchedPlaylistView {
    #[serde(flatten)]
    pub playlist: WatchedPlaylist,
    pub checking: bool,
}

#[derive(Serialize, Deserialize)]
struct WatchFile {
    version: u32,
    playlists: Vec<WatchedPlaylist>,
}

#[derive(Default)]
struct WatchState {
    playlists: Vec<WatchedPlaylist>,
    checking: HashSet<String>,
}

/// Shared watch list. Clones refer to the same list.
#[derive(Clone, Default)]
pub(super) struct PlaylistWatcher {
    state: Arc<Mutex<WatchState>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// The playlist id in an `open.spotify.com/playlist/<id>` or
/// `spotify:playlist:<id>` link.
fn playlist_id(link: &str) -> Option<String> {
    let link = link.trim();
    let rest = link
        .strip_prefix("spotify:playlist:")
        .or_else(|| link.split_once("open.spotify.com/").map(|(_, rest)| rest))?;
    let rest = rest.strip_prefix("playlist/").or_else(|| {
        rest.split_once("/playlist/")
            .filter(|(locale, _)| locale.starts_with("intl-"))
            .map(|(_, rest)| rest)
    })?;
    let id: String = rest
        .chars()
        .take_while(char::is_ascii_alphanumeric)
        .collect();
    is_spotify_id(&id).then_some(id)
}

fn path() -> PathBuf {
    default_nightingale_dir().join(WATCH_FILE)
}

fn load() -> Vec<WatchedPlaylist> {
    let Ok(raw) = std::fs::read_to_string(path()) else {
        return Vec::new();
    };
    match serde_json::from_str::<WatchFile>(&raw) {
        Ok(file) if file.version == WATCH_VERSION => file
            .playlists
            .into_iter()
            .filter(|playlist| is_spotify_id(&playlist.id))
            .take(MAX_WATCHES)
            .collect(),
        Ok(_) => {
            warn!("[song-requests] unsupported watched playlist version; ignoring the file");
            Vec::new()
        }
        Err(error) => {
            warn!("[song-requests] unreadable watched playlists ({error}); ignoring the file");
            Vec::new()
        }
    }
}

fn save(playlists: &[WatchedPlaylist]) {
    let file = WatchFile {
        version: WATCH_VERSION,
        playlists: playlists.to_vec(),
    };
    let target = path();
    let result = serde_json::to_vec(&file)
        .map_err(std::io::Error::other)
        .and_then(|bytes| {
            let staging = target.with_extension("json.tmp");
            std::fs::write(&staging, bytes)?;
            std::fs::rename(&staging, &target)
        });
    if let Err(error) = result {
        warn!("[song-requests] could not save watched playlists: {error}");
    }
}

impl PlaylistWatcher {
    fn lock(&self) -> MutexGuard<'_, WatchState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The saved watch list, with a background thread that checks each
    /// playlist when it is due.
    pub(super) fn start(queue: SongRequestQueue) -> Self {
        let watcher = Self::default();
        watcher.lock().playlists = load();
        let scheduler = watcher.clone();
        std::thread::spawn(move || {
            loop {
                scheduler.check_due(&queue);
                std::thread::sleep(SCHEDULER_TICK);
            }
        });
        watcher
    }

    pub(super) fn list(&self) -> Vec<WatchedPlaylistView> {
        let state = self.lock();
        state
            .playlists
            .iter()
            .map(|playlist| WatchedPlaylistView {
                checking: state.checking.contains(&playlist.id),
                playlist: playlist.clone(),
            })
            .collect()
    }

    pub(super) fn watch(
        &self,
        queue: &SongRequestQueue,
        link: &str,
    ) -> Result<WatchedPlaylistView, SongRequestError> {
        requests_dir(&AppConfig::load())?;
        let id = playlist_id(link).ok_or_else(|| {
            SongRequestError::Invalid("Paste a Spotify playlist link to watch it".to_string())
        })?;
        {
            let mut state = self.lock();
            if !state.playlists.iter().any(|playlist| playlist.id == id) {
                if state.playlists.len() >= MAX_WATCHES {
                    return Err(SongRequestError::Invalid(
                        "You are watching too many playlists".to_string(),
                    ));
                }
                state.playlists.push(WatchedPlaylist {
                    id: id.clone(),
                    title: None,
                    last_checked: None,
                    last_added: 0,
                    last_error: None,
                });
                save(&state.playlists);
            }
        }
        self.check_in_background(queue, &id)?;
        self.list()
            .into_iter()
            .find(|view| view.playlist.id == id)
            .ok_or_else(|| SongRequestError::Failed("The playlist was not saved".to_string()))
    }

    pub(super) fn unwatch(&self, id: &str) {
        let mut state = self.lock();
        let before = state.playlists.len();
        state.playlists.retain(|playlist| playlist.id != id);
        if state.playlists.len() != before {
            save(&state.playlists);
        }
    }

    /// Start checking one watched playlist now, unless a check is running.
    pub(super) fn check_in_background(
        &self,
        queue: &SongRequestQueue,
        id: &str,
    ) -> Result<(), SongRequestError> {
        {
            let mut state = self.lock();
            if !state.playlists.iter().any(|playlist| playlist.id == id) {
                return Err(SongRequestError::Invalid(
                    "That playlist is not watched".to_string(),
                ));
            }
            if !state.checking.insert(id.to_string()) {
                return Ok(());
            }
        }
        let watcher = self.clone();
        let queue = queue.clone();
        let id = id.to_string();
        std::thread::spawn(move || watcher.run_check(&queue, &id));
        Ok(())
    }

    fn check_due(&self, queue: &SongRequestQueue) {
        let due: Vec<String> = {
            let mut state = self.lock();
            let now = now();
            let due: Vec<String> = state
                .playlists
                .iter()
                .filter(|playlist| {
                    playlist
                        .last_checked
                        .is_none_or(|checked| now.saturating_sub(checked) >= CHECK_EVERY.as_secs())
                })
                .map(|playlist| playlist.id.clone())
                .filter(|id| !state.checking.contains(id))
                .collect();
            state.checking.extend(due.iter().cloned());
            due
        };
        for id in due {
            self.run_check(queue, &id);
        }
    }

    fn run_check(&self, queue: &SongRequestQueue, id: &str) {
        let outcome = check(queue, id);
        let mut state = self.lock();
        state.checking.remove(id);
        let Some(playlist) = state
            .playlists
            .iter_mut()
            .find(|playlist| playlist.id == id)
        else {
            return;
        };
        playlist.last_checked = Some(now());
        match outcome {
            Ok((title, added)) => {
                if title.is_some() {
                    playlist.title = title;
                }
                playlist.last_added = added;
                playlist.last_error = None;
            }
            Err(error) => {
                warn!("[song-requests] watched playlist check failed: {error}");
                playlist.last_added = 0;
                playlist.last_error =
                    Some(error.to_string().chars().take(MAX_ERROR_CHARS).collect());
            }
        }
        save(&state.playlists);
    }
}

/// Look the playlist up and queue the songs that are not downloaded yet.
fn check(queue: &SongRequestQueue, id: &str) -> Result<(Option<String>, usize), SongRequestError> {
    let out_dir = requests_dir(&AppConfig::load())?;
    let result = lookup(
        &format!("https://open.spotify.com/playlist/{id}"),
        Requester::Host,
    )?;
    if !matches!(result.kind, LookupKind::Playlist) {
        return Err(SongRequestError::Failed(
            "Spotify did not return a playlist".to_string(),
        ));
    }
    let missing: Vec<_> = result
        .tracks
        .into_iter()
        .filter(|track| index::existing(&out_dir, &track.id).is_none())
        .collect();
    let added = if missing.is_empty() {
        0
    } else {
        queue.enqueue(missing, Requester::Host)?.added
    };
    Ok((result.title, added))
}
