use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::cache::profiles_path;

const MAX_SINGER_NAME_CHARS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ScoreRecord {
    pub profile: String,
    pub song_hash: String,
    pub score: u32,
    pub played_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, TS)]
#[ts(export)]
pub struct ProfileStore {
    pub active: Option<String>,
    pub profiles: Vec<String>,
    #[serde(default)]
    pub scores: Vec<ScoreRecord>,
    /// Profile name to the owner it belongs to. A profile without an entry is
    /// shared: it belongs to the desktop user or, on a server with accounts,
    /// to the admin.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    #[ts(skip)]
    owners: HashMap<String, String>,
    /// The active profile of each owner. `active` is the shared one.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    #[ts(skip)]
    active_by_owner: HashMap<String, String>,
}

/// A profile name that already belongs to someone else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProfileNameTaken;

impl ProfileStore {
    pub fn load() -> Self {
        let path = profiles_path();

        if path.is_file() {
            std::fs::read_to_string(&path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            Self::default()
        }
    }

    pub fn save(&self) {
        let path = profiles_path();

        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(path, json);
        }
    }

    /// What one owner sees: their own profiles and active profile, with
    /// everyone's scores so leaderboards stay shared. `None` is the shared
    /// owner.
    #[must_use]
    pub fn view_for(mut self, owner: Option<&str>) -> Self {
        self.active = self.active_for(owner).map(str::to_string);
        self.profiles = self
            .profiles
            .iter()
            .filter(|name| self.owner_of(name) == owner)
            .cloned()
            .collect();
        self.owners.clear();
        self.active_by_owner.clear();
        self
    }

    /// Creates the profile for `owner` and makes it their active one.
    ///
    /// # Errors
    ///
    /// Fails when the name already belongs to a different owner.
    pub fn create_profile(
        &mut self,
        name: String,
        owner: Option<&str>,
    ) -> Result<(), ProfileNameTaken> {
        if self.profiles.contains(&name) {
            if self.owner_of(&name) != owner {
                return Err(ProfileNameTaken);
            }
        } else {
            self.profiles.push(name.clone());
            if let Some(owner) = owner {
                self.owners.insert(name.clone(), owner.to_string());
            }
        }

        self.set_active(owner, Some(name));
        self.save();
        Ok(())
    }

    pub fn switch_profile(&mut self, name: &str, owner: Option<&str>) {
        if self.owns(name, owner) {
            self.set_active(owner, Some(name.to_string()));
            self.save();
        }
    }

    pub fn delete_profile(&mut self, name: &str, owner: Option<&str>) {
        if !self.owns(name, owner) {
            return;
        }

        self.profiles.retain(|n| n != name);
        self.owners.remove(name);
        self.scores.retain(|r| r.profile != name);

        if self.active_for(owner) == Some(name) {
            let next = self
                .profiles
                .iter()
                .find(|candidate| self.owner_of(candidate) == owner)
                .cloned();
            self.set_active(owner, next);
        }

        self.save();
    }

    /// Hands an owner's profiles to the shared owner, keeping their scores.
    pub fn release_owner(&mut self, owner: &str) {
        self.owners.retain(|_, candidate| candidate != owner);
        self.active_by_owner.remove(owner);
        self.save();
    }

    pub fn add_score(
        &mut self,
        song_hash: &str,
        score: u32,
        profile: Option<&str>,
        owner: Option<&str>,
    ) {
        let profile = match profile.or(self.active_for(owner)) {
            Some(profile) if self.owns(profile, owner) => profile.to_string(),
            _ => return,
        };
        self.record_score(song_hash, score, profile);
    }

    fn owner_of(&self, name: &str) -> Option<&str> {
        self.owners.get(name).map(String::as_str)
    }

    fn owns(&self, name: &str, owner: Option<&str>) -> bool {
        self.profiles.iter().any(|candidate| candidate == name) && self.owner_of(name) == owner
    }

    fn active_for(&self, owner: Option<&str>) -> Option<&str> {
        match owner {
            Some(owner) => self.active_by_owner.get(owner).map(String::as_str),
            None => self.active.as_deref(),
        }
    }

    fn set_active(&mut self, owner: Option<&str>, name: Option<String>) {
        match (owner, name) {
            (Some(owner), Some(name)) => {
                self.active_by_owner.insert(owner.to_string(), name);
            }
            (Some(owner), None) => {
                self.active_by_owner.remove(owner);
            }
            (None, name) => self.active = name,
        }
    }

    /// Records a party singer's score under their own name, adding the profile
    /// when it is new. The active profile stays whoever the host picked.
    pub fn add_singer_score(&mut self, song_hash: &str, score: u32, singer: &str) {
        let name: String = singer.trim().chars().take(MAX_SINGER_NAME_CHARS).collect();
        if name.is_empty() {
            return;
        }
        if !self.profiles.contains(&name) {
            self.profiles.push(name.clone());
        }
        self.record_score(song_hash, score, name);
    }

    fn record_score(&mut self, song_hash: &str, score: u32, profile: String) {
        let played_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.scores.push(ScoreRecord {
            profile,
            song_hash: song_hash.to_string(),
            score,
            played_at,
        });
        self.save();
    }

    pub fn best_score(&self, song_hash: &str, profile: &str) -> Option<u32> {
        self.scores
            .iter()
            .filter(|r| r.song_hash == song_hash && r.profile == profile)
            .map(|r| r.score)
            .max()
    }

    pub fn top_scores_for_song(&self, song_hash: &str, limit: usize) -> Vec<(String, u32)> {
        let mut best: HashMap<&str, u32> = HashMap::new();
        for record in &self.scores {
            if record.song_hash == song_hash {
                let entry = best.entry(&record.profile).or_insert(0);
                if record.score > *entry {
                    *entry = record.score;
                }
            }
        }
        let mut sorted: Vec<(String, u32)> = best
            .into_iter()
            .map(|(name, score)| (name.to_string(), score))
            .collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1));
        sorted.truncate(limit);
        sorted
    }
}
