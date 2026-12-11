use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::{AppConfig, PartyError, PartyGuest, Song, SongsStore};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackQueueEntry {
    pub id: String,
    pub song: Song,
    pub tempo: f64,
    pub key_offset: i32,
    /// The party guest who asked for this song; `None` when the host queued it.
    pub requested_by: Option<PartyGuest>,
}

#[derive(Debug, Default)]
pub struct PlaybackQueue {
    entries: Mutex<VecDeque<PlaybackQueueEntry>>,
    next_id: AtomicU64,
}

impl PlaybackQueue {
    pub fn entries(&self) -> Result<Vec<PlaybackQueueEntry>, String> {
        self.entries
            .lock()
            .map(|entries| entries.iter().cloned().collect())
            .map_err(|_| "playback queue lock poisoned".to_string())
    }

    pub fn add(
        &self,
        file_hash: &str,
        source_id: Option<&str>,
        tempo: f64,
        key_offset: i32,
        add_to_front: bool,
    ) -> Result<Vec<PlaybackQueueEntry>, String> {
        let song = load_queueable_song(file_hash, source_id)?;
        let fair_rotation = AppConfig::load().karaoke_fair_rotation();
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;

        let entry = PlaybackQueueEntry {
            id: self.next_entry_id(),
            song,
            tempo,
            key_offset,
            requested_by: None,
        };
        if add_to_front {
            entries.push_front(entry);
        } else {
            let index = turn_index(&entries, None, fair_rotation);
            entries.insert(index, entry);
        }

        Ok(entries.iter().cloned().collect())
    }

    /// Queues a guest's request at the song's own tempo and key. A song that
    /// is already waiting is refused so one tap cannot fill the queue.
    pub fn add_requested(
        &self,
        file_hash: &str,
        guest: PartyGuest,
    ) -> Result<Vec<PlaybackQueueEntry>, String> {
        let song = load_queueable_song(file_hash, None)?;
        let fair_rotation = AppConfig::load().karaoke_fair_rotation();
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;

        if entries
            .iter()
            .any(|entry| entry.song.file_hash == song.file_hash)
        {
            return Err(PartyError::AlreadyQueued.code().to_string());
        }

        let index = turn_index(&entries, Some(guest.id.as_str()), fair_rotation);
        entries.insert(
            index,
            PlaybackQueueEntry {
                id: self.next_entry_id(),
                tempo: song.tempo,
                key_offset: song.key_offset,
                song,
                requested_by: Some(guest),
            },
        );

        Ok(entries.iter().cloned().collect())
    }

    /// Removes an entry only if this guest requested it. A missing entry is
    /// not an error: someone else already removed it or it started playing.
    pub fn remove_requested(
        &self,
        id: &str,
        guest_id: &str,
    ) -> Result<Vec<PlaybackQueueEntry>, String> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;

        if let Some(entry) = entries.iter().find(|entry| entry.id == id) {
            let owned = entry
                .requested_by
                .as_ref()
                .is_some_and(|guest| guest.id == guest_id);
            if !owned {
                return Err(PartyError::NotRequester.code().to_string());
            }
        }
        entries.retain(|entry| entry.id != id);

        Ok(entries.iter().cloned().collect())
    }

    fn next_entry_id(&self) -> String {
        self.next_id.fetch_add(1, Ordering::Relaxed).to_string()
    }

    pub fn move_entry(
        &self,
        id: &str,
        target_index: usize,
    ) -> Result<Vec<PlaybackQueueEntry>, String> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;
        let source_index = entries
            .iter()
            .position(|entry| entry.id == id)
            .ok_or_else(|| "queue entry not found".to_string())?;

        if target_index >= entries.len() {
            return Err("queue position out of range".to_string());
        }

        let entry = entries
            .remove(source_index)
            .ok_or_else(|| "queue entry not found".to_string())?;
        let target_index = target_index.min(entries.len());
        entries.insert(target_index, entry);

        Ok(entries.iter().cloned().collect())
    }

    pub fn remove(&self, id: &str) -> Result<Vec<PlaybackQueueEntry>, String> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;

        entries.retain(|entry| entry.id != id);

        Ok(entries.iter().cloned().collect())
    }

    pub fn clear(&self) -> Result<Vec<PlaybackQueueEntry>, String> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "playback queue lock poisoned".to_string())?;

        entries.clear();

        Ok(Vec::new())
    }
}

/// Who sings an entry: the guest who asked for it, or `None` for the host.
fn singer_of(entry: &PlaybackQueueEntry) -> Option<&str> {
    entry.requested_by.as_ref().map(|guest| guest.id.as_str())
}

/// Where a singer's new song goes. Without fair rotation that is the end.
///
/// With it, the waiting entries are read front to back as rounds in which
/// every singer appears at most once; a round ends just before the first
/// entry whose singer it already contains. The song joins the first round
/// its singer is not part of yet, behind everyone already in that round.
/// Existing entries keep their order.
fn turn_index(
    entries: &VecDeque<PlaybackQueueEntry>,
    singer: Option<&str>,
    fair_rotation: bool,
) -> usize {
    if !fair_rotation {
        return entries.len();
    }

    let mut round: Vec<Option<&str>> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let entry_singer = singer_of(entry);
        if round.contains(&entry_singer) {
            if !round.contains(&singer) {
                return index;
            }
            round.clear();
        }
        round.push(entry_singer);
    }

    entries.len()
}

fn load_queueable_song(file_hash: &str, source_id: Option<&str>) -> Result<Song, String> {
    let song = SongsStore::load_by_hash(file_hash, source_id)
        .ok_or_else(|| "song not found".to_string())?;
    if !song.is_analyzed {
        return Err("song must be analyzed before it can be queued".to_string());
    }

    Ok(song)
}
