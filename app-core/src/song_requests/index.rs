//! Which requested Spotify track became which file in the Requests folder,
//! so a track that is already downloaded is never fetched again.

use std::{
    collections::BTreeMap,
    path::{Component, Path},
    sync::{Mutex, PoisonError},
};

use serde::{Deserialize, Serialize};
use tracing::warn;

const INDEX_FILE: &str = ".nightingale-requests.json";
const INDEX_VERSION: u32 = 1;

/// Downloads finish in parallel; each update reads and rewrites the index.
static INDEX_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
struct RequestIndex {
    version: u32,
    /// Spotify track id -> path relative to the Requests folder.
    tracks: BTreeMap<String, String>,
}

impl Default for RequestIndex {
    fn default() -> Self {
        Self {
            version: INDEX_VERSION,
            tracks: BTreeMap::new(),
        }
    }
}

/// `None` when the index exists but cannot be read; it is then left untouched.
fn load(dir: &Path) -> Option<RequestIndex> {
    let path = dir.join(INDEX_FILE);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Some(RequestIndex::default());
    };
    match serde_json::from_str::<RequestIndex>(&raw) {
        Ok(index) if index.version == INDEX_VERSION => Some(index),
        Ok(_) => {
            warn!("[song-requests] unsupported request index version; not updating it");
            None
        }
        Err(error) => {
            warn!("[song-requests] unreadable request index ({error}); not updating it");
            None
        }
    }
}

fn is_relative_inside(path: &str) -> bool {
    let path = Path::new(path);
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

/// The file an earlier request for `track_id` produced, if it still exists.
pub(super) fn existing(dir: &Path, track_id: &str) -> Option<String> {
    let index = load(dir)?;
    let relative = index.tracks.get(track_id)?;
    (is_relative_inside(relative) && dir.join(relative).is_file()).then(|| relative.clone())
}

pub(super) fn record(dir: &Path, track_id: &str, relative: &str) {
    if !is_relative_inside(relative) {
        return;
    }
    update(dir, |index| {
        index
            .tracks
            .insert(track_id.to_string(), relative.to_string());
    });
}

/// Drop every track that points at `relative`, so it can be requested again.
pub(super) fn forget(dir: &Path, relative: &Path) {
    update(dir, |index| {
        index
            .tracks
            .retain(|_, recorded| Path::new(recorded) != relative);
    });
}

fn update(dir: &Path, change: impl FnOnce(&mut RequestIndex)) {
    let _guard = INDEX_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(mut index) = load(dir) else {
        return;
    };
    change(&mut index);

    let result = serde_json::to_vec_pretty(&index)
        .map_err(std::io::Error::other)
        .and_then(|bytes| {
            let staging = dir.join(format!("{INDEX_FILE}.tmp"));
            std::fs::write(&staging, bytes)?;
            std::fs::rename(&staging, dir.join(INDEX_FILE))
        });
    if let Err(error) = result {
        warn!("[song-requests] could not update the request index: {error}");
    }
}
