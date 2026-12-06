//! Requests that have not finished downloading are saved here, so they are
//! queued again when Nightingale restarts.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tracing::warn;

use super::{RequestJob, RequestTrack, Requester};
use crate::cache::default_nightingale_dir;

const PENDING_FILE: &str = "song-requests.json";
const PENDING_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
pub(super) struct PendingRequest {
    pub track: RequestTrack,
    pub requester: Requester,
}

#[derive(Serialize, Deserialize)]
struct PendingFile {
    version: u32,
    requests: Vec<PendingRequest>,
}

fn path() -> PathBuf {
    default_nightingale_dir().join(PENDING_FILE)
}

pub(super) fn load() -> Vec<PendingRequest> {
    let Ok(raw) = std::fs::read_to_string(path()) else {
        return Vec::new();
    };
    match serde_json::from_str::<PendingFile>(&raw) {
        Ok(file) if file.version == PENDING_VERSION => file
            .requests
            .into_iter()
            .filter_map(|request| {
                let track = request.track.validated().ok()?;
                Some(PendingRequest {
                    track,
                    requester: request.requester,
                })
            })
            .collect(),
        Ok(_) => {
            warn!("[song-requests] unsupported saved request version; starting empty");
            Vec::new()
        }
        Err(error) => {
            warn!("[song-requests] unreadable saved requests ({error}); starting empty");
            Vec::new()
        }
    }
}

pub(super) fn save<'a>(jobs: impl Iterator<Item = &'a RequestJob>) {
    let file = PendingFile {
        version: PENDING_VERSION,
        requests: jobs
            .filter(|job| !job.status.is_finished())
            .map(|job| PendingRequest {
                track: job.track.clone(),
                requester: job.requester,
            })
            .collect(),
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
        warn!("[song-requests] could not save pending requests: {error}");
    }
}
