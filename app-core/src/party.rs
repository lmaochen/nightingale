//! Party karaoke session: the guests who joined from their phones and the
//! song that is on stage.
//!
//! The playback queue, transport and settings stay where every other surface
//! reads them. This module only adds what a party needs on top: a join ticket
//! that proves a phone entered the PIN, and who is singing right now.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::AppConfig;

const MAX_GUESTS: usize = 200;
const MAX_NAME_CHARS: usize = 32;
const TOKEN_BYTES: usize = 16;
const GUEST_ID_BYTES: usize = 8;
const REACTION_WINDOW: Duration = Duration::from_secs(1);
const MAX_REACTIONS_PER_WINDOW: u8 = 2;

/// Host settings a party request is checked against. Read from the config per
/// request so a changed PIN or permission applies without a restart.
#[derive(Debug, Clone)]
pub struct PartyRules {
    pub enabled: bool,
    pub pin: String,
    pub allow_guest_controls: bool,
    pub reactions: bool,
}

impl PartyRules {
    pub fn from_config(config: &AppConfig) -> Self {
        Self {
            enabled: config.karaoke_enabled(),
            pin: config.karaoke_pin(),
            allow_guest_controls: config.karaoke_allow_guest_controls(),
            reactions: config.karaoke_reactions(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartyError {
    Disabled,
    InvalidPin,
    NameRequired,
    NotJoined,
    ControlsDisabled,
    NotRequester,
    AlreadyQueued,
    ReactionsDisabled,
    ReactionsTooFast,
}

impl PartyError {
    /// Stable identifier clients translate; never shown as-is.
    pub fn code(self) -> &'static str {
        match self {
            Self::Disabled => "party-disabled",
            Self::InvalidPin => "party-invalid-pin",
            Self::NameRequired => "party-name-required",
            Self::NotJoined => "party-not-joined",
            Self::ControlsDisabled => "party-controls-disabled",
            Self::NotRequester => "party-not-requester",
            Self::AlreadyQueued => "party-already-queued",
            Self::ReactionsDisabled => "party-reactions-disabled",
            Self::ReactionsTooFast => "party-reactions-too-fast",
        }
    }
}

/// A guest as other clients see them. The id is opaque and survives
/// reconnects, so queue entries keep their requester when a phone sleeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyGuest {
    pub id: String,
    pub name: String,
}

/// Returned once on join. The token is the guest's credential for every later
/// request and is never included in a snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyTicket {
    pub token: String,
    pub guest: PartyGuest,
}

/// The fixed set of reactions a guest may send to the screen. Anything else
/// fails to decode and never reaches the session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PartyReaction {
    Clap,
    Fire,
    Heart,
    Laugh,
    Party,
}

/// What the playback surface says is on stage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyStage {
    pub file_hash: String,
    pub title: String,
    pub artist: String,
    pub singer: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartySnapshot {
    pub enabled: bool,
    pub allow_guest_controls: bool,
    pub reactions: bool,
    pub guests: Vec<PartyGuest>,
    pub stage: Option<PartyStage>,
}

#[derive(Debug)]
struct Member {
    token: String,
    guest: PartyGuest,
    /// Logical clock value of the last authenticated request.
    last_seen: u64,
    /// Start of the current rate-limit window and the reactions sent in it.
    reactions: Option<(Instant, u8)>,
}

#[derive(Debug, Default)]
struct Inner {
    members: Vec<Member>,
    stage: Option<PartyStage>,
    clock: u64,
}

impl Inner {
    fn tick(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    fn member_mut(&mut self, token: &str) -> Option<&mut Member> {
        self.members
            .iter_mut()
            .find(|member| constant_time_eq(member.token.as_bytes(), token.as_bytes()))
    }
}

#[derive(Debug, Default)]
pub struct PartySession {
    inner: Mutex<Inner>,
}

impl PartySession {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn join(
        &self,
        rules: &PartyRules,
        pin: &str,
        name: &str,
    ) -> Result<PartyTicket, PartyError> {
        if !rules.enabled {
            return Err(PartyError::Disabled);
        }
        if !constant_time_eq(pin.trim().as_bytes(), rules.pin.as_bytes()) {
            return Err(PartyError::InvalidPin);
        }
        let name = clean_name(name)?;

        let mut inner = self.lock();
        if inner.members.len() >= MAX_GUESTS
            && let Some(stalest) = inner
                .members
                .iter()
                .enumerate()
                .min_by_key(|(_, member)| member.last_seen)
                .map(|(index, _)| index)
        {
            inner.members.remove(stalest);
        }

        let last_seen = inner.tick();
        let ticket = PartyTicket {
            token: random_hex::<TOKEN_BYTES>(),
            guest: PartyGuest {
                id: random_hex::<GUEST_ID_BYTES>(),
                name,
            },
        };
        inner.members.push(Member {
            token: ticket.token.clone(),
            guest: ticket.guest.clone(),
            last_seen,
            reactions: None,
        });

        Ok(ticket)
    }

    /// Authenticates a ticket. Every guest request goes through here.
    pub fn guest(&self, rules: &PartyRules, token: &str) -> Result<PartyGuest, PartyError> {
        if !rules.enabled {
            return Err(PartyError::Disabled);
        }

        let mut inner = self.lock();
        let last_seen = inner.tick();
        let member = inner.member_mut(token).ok_or(PartyError::NotJoined)?;
        member.last_seen = last_seen;

        Ok(member.guest.clone())
    }

    /// Re-enters with a stored ticket, optionally under a new display name.
    /// Returns whether the name other clients see changed.
    pub fn resume(
        &self,
        rules: &PartyRules,
        token: &str,
        name: Option<&str>,
    ) -> Result<(PartyGuest, bool), PartyError> {
        let current = self.guest(rules, token)?;
        let Some(name) = name else {
            return Ok((current, false));
        };
        let name = clean_name(name)?;
        if name == current.name {
            return Ok((current, false));
        }

        let mut inner = self.lock();
        let member = inner.member_mut(token).ok_or(PartyError::NotJoined)?;
        member.guest.name = name;

        Ok((member.guest.clone(), true))
    }

    /// Returns whether a guest was removed.
    pub fn leave(&self, token: &str) -> bool {
        let mut inner = self.lock();
        let before = inner.members.len();
        inner
            .members
            .retain(|member| !constant_time_eq(member.token.as_bytes(), token.as_bytes()));

        inner.members.len() != before
    }

    /// Accepts a reaction from a joined guest while the host allows them, at
    /// most [`MAX_REACTIONS_PER_WINDOW`] per [`REACTION_WINDOW`] per guest.
    /// `now` is the caller's monotonic clock reading.
    pub fn react(&self, rules: &PartyRules, token: &str, now: Instant) -> Result<(), PartyError> {
        if !rules.enabled {
            return Err(PartyError::Disabled);
        }
        if !rules.reactions {
            return Err(PartyError::ReactionsDisabled);
        }

        let mut inner = self.lock();
        let last_seen = inner.tick();
        let member = inner.member_mut(token).ok_or(PartyError::NotJoined)?;
        member.last_seen = last_seen;

        let sent = match member.reactions {
            Some((started, sent)) if now.saturating_duration_since(started) < REACTION_WINDOW => {
                sent
            }
            _ => {
                member.reactions = Some((now, 1));
                return Ok(());
            }
        };
        if sent >= MAX_REACTIONS_PER_WINDOW {
            return Err(PartyError::ReactionsTooFast);
        }
        if let Some((_, count)) = member.reactions.as_mut() {
            *count = sent + 1;
        }

        Ok(())
    }

    /// Returns whether the stage changed.
    pub fn set_stage(&self, stage: Option<PartyStage>) -> bool {
        let mut inner = self.lock();
        if inner.stage == stage {
            return false;
        }
        inner.stage = stage;

        true
    }

    pub fn snapshot(&self, rules: &PartyRules) -> PartySnapshot {
        let inner = self.lock();

        PartySnapshot {
            enabled: rules.enabled,
            allow_guest_controls: rules.allow_guest_controls,
            reactions: rules.reactions,
            guests: inner
                .members
                .iter()
                .map(|member| member.guest.clone())
                .collect(),
            stage: inner.stage.clone(),
        }
    }
}

/// Names are shown as entered; only surrounding whitespace is dropped and the
/// length is bounded.
fn clean_name(name: &str) -> Result<String, PartyError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(PartyError::NameRequired);
    }

    Ok(name.chars().take(MAX_NAME_CHARS).collect())
}

fn random_hex<const N: usize>() -> String {
    rand::random::<[u8; N]>()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }

    left.iter()
        .zip(right)
        .fold(0_u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}
