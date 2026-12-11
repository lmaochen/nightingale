mod vendor;

use std::{
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

use app_core::{
    AnalysisQueue, AppConfig, CacheStats, LibraryMenuItems, LibrarySource, LoadSongsParams,
    PartyError, PartyGuest, PartyReaction, PartyRules, PartySession, PartyStage,
    PixabayVideoDownloaded, PlaybackQueue, PlaybackSession, PlaybackSessionStore, ProfileStore,
    RequestTrack, Requester, SongRequestError, SongRequestQueue, SongTarget, SongsStore,
    ensure_mp3_stems_ready_payload, load_lyrics_file, load_sidecar_lrc, save_lyrics_and_realign,
    search_lrclib_for_hash, shift_key_done_payload, shift_tempo_done_payload,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub trait CommandRuntime: Send + Sync + 'static {
    fn emit(&self, name: &str, payload: Value);

    fn set_monitor_gain(&self, _gain: f32) {}

    fn set_monitor_echo(&self, _enabled: bool) {}

    fn allow_directory(&self, _path: &Path) -> Result<(), String> {
        Ok(())
    }

    fn resolve_export_directory(&self, requested: Option<&Path>) -> Result<PathBuf, String> {
        requested
            .map(Path::to_path_buf)
            .ok_or_else(|| "export destination required".to_string())
    }
}

#[derive(Clone)]
pub struct CommandState {
    runtime: Arc<dyn CommandRuntime>,
    playback_queue: Arc<PlaybackQueue>,
    party: Arc<PartySession>,
    playback_sessions: Arc<PlaybackSessionStore>,
    playback_status: Arc<Mutex<PlaybackStatus>>,
    playback_progress: Arc<Mutex<PlaybackProgress>>,
    playback_options: Arc<Mutex<PlaybackOptions>>,
    remote_microphones: Arc<Mutex<Vec<RemoteMicrophone>>>,
    song_requests: SongRequestQueue,
}

impl CommandState {
    pub fn new(runtime: Arc<dyn CommandRuntime>) -> Self {
        Self {
            runtime,
            playback_queue: Arc::new(PlaybackQueue::default()),
            party: Arc::new(PartySession::default()),
            playback_sessions: Arc::new(PlaybackSessionStore::default()),
            playback_status: Arc::new(Mutex::new(PlaybackStatus::default())),
            playback_progress: Arc::new(Mutex::new(PlaybackProgress::default())),
            playback_options: Arc::new(Mutex::new(PlaybackOptions::default())),
            remote_microphones: Arc::new(Mutex::new(Vec::new())),
            song_requests: SongRequestQueue::restore(),
        }
    }

    fn playback_status(&self) -> PlaybackStatus {
        self.playback_status
            .lock()
            .map(|status| *status)
            .unwrap_or_default()
    }

    fn set_playback_status(&self, next: PlaybackStatus) -> PlaybackStatus {
        let Ok(mut status) = self.playback_status.lock() else {
            return PlaybackStatus::default();
        };
        *status = next;
        *status
    }

    fn playback_progress(&self) -> PlaybackProgress {
        self.playback_progress
            .lock()
            .map(|progress| *progress)
            .unwrap_or_default()
    }

    fn set_playback_progress(&self, next: PlaybackProgress) -> PlaybackProgress {
        let Ok(mut progress) = self.playback_progress.lock() else {
            return PlaybackProgress::default();
        };
        *progress = next;
        *progress
    }

    fn playback_options(&self) -> PlaybackOptions {
        self.playback_options
            .lock()
            .map(|options| options.clone())
            .unwrap_or_default()
    }

    fn set_playback_options(&self, next: PlaybackOptions) -> PlaybackOptions {
        let Ok(mut options) = self.playback_options.lock() else {
            return PlaybackOptions::default();
        };
        *options = next;
        options.clone()
    }

    fn remote_microphones(&self) -> Vec<RemoteMicrophone> {
        self.remote_microphones
            .lock()
            .map(|microphones| microphones.clone())
            .unwrap_or_default()
    }

    fn set_remote_microphones(&self, microphones: Vec<RemoteMicrophone>) -> Vec<RemoteMicrophone> {
        let Ok(mut stored) = self.remote_microphones.lock() else {
            return Vec::new();
        };
        *stored = microphones;
        stored.clone()
    }
}

/// What a remote client needs to know to mirror the host's playback actions.
/// The playback surface publishes it; other clients (the phone) read it. It
/// lives in the transport-neutral command state so desktop and web agree.
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatus {
    pub active: bool,
    pub paused: bool,
    /// The end-of-song result screen is up.
    pub finished: bool,
    /// The queue has another entry to start.
    pub has_next: bool,
    /// Playback owns a separate window, which changes the exit wording.
    pub session_playback: bool,
}

/// Microphone the host offers to remote clients. Device IDs only mean
/// something on the host, so the phone picks from this published list.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteMicrophone {
    pub device_id: String,
    pub label: String,
}

/// What the playback surface publishes continuously so a remote can mirror the
/// host's transport without owning a second clock. The host interpolates its
/// own timeline; remotes only read what it last published.
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackProgress {
    pub active: bool,
    /// The audio engine is advancing, so a remote may interpolate between updates.
    pub playing: bool,
    pub paused: bool,
    pub finished: bool,
    pub has_next: bool,
    pub session_playback: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub skip_intro: bool,
    pub skip_outro: bool,
    /// A long stretch without lyrics is playing and can be skipped.
    #[serde(default)]
    pub skip_gap: bool,
    /// Absolute targets so remotes never guess a lyric boundary themselves.
    pub previous_line_ms: Option<u64>,
    pub next_line_ms: Option<u64>,
}

/// A labelled choice the host offers to remotes. Keys stay opaque to the
/// transport; the host is the only side that knows what they resolve to.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteOption {
    pub key: String,
    pub label: String,
}

/// Playback settings the host offers to remotes. Published on change only: it
/// carries option lists, so it must not ride the progress tick.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackOptions {
    pub guide_volume: f32,
    pub guide_available: bool,
    /// Several singers own their own microphones, so remotes hide per-singer controls.
    pub multiplayer: bool,
    pub mic_enabled: bool,
    pub mic_monitor_enabled: bool,
    pub selected_mic_id: Option<String>,
    pub microphones: Vec<RemoteMicrophone>,
    pub themes: Vec<RemoteOption>,
    pub theme_key: String,
    pub flavors: Vec<RemoteOption>,
    pub flavor_key: String,
    pub flavor_available: bool,
    #[serde(default)]
    pub lyrics_vertical: Vec<RemoteOption>,
    #[serde(default)]
    pub lyrics_vertical_key: String,
    #[serde(default)]
    pub lyrics_horizontal: Vec<RemoteOption>,
    #[serde(default)]
    pub lyrics_horizontal_key: String,
    /// Lyric size as a multiplier of the default, within the published bounds.
    #[serde(default)]
    pub lyrics_scale: f32,
    #[serde(default)]
    pub lyrics_scale_min: f32,
    #[serde(default)]
    pub lyrics_scale_max: f32,
}

/// Fine-grained transport and settings actions a remote can request. Values are
/// checked against the published snapshot before the playback surface sees them.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum PlaybackControl {
    Seek { position_ms: u64 },
    SkipIntro,
    SkipOutro,
    SkipGap,
    SetGuideVolume { volume: f32 },
    ToggleMic,
    SelectMic { device_id: String },
    ToggleMonitoring,
    SelectTheme { key: String },
    SelectFlavor { key: String },
    SelectLyricsVertical { key: String },
    SelectLyricsHorizontal { key: String },
    SetLyricsScale { scale: f32 },
}

/// Actions a remote can ask the playback surface to perform.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlaybackCommand {
    Pause,
    Resume,
    /// Start the next queued entry, abandoning the current song if needed.
    Next,
    Exit,
}

fn sanitize_control(
    control: PlaybackControl,
    options: &PlaybackOptions,
    progress: &PlaybackProgress,
) -> Option<PlaybackControl> {
    match control {
        PlaybackControl::Seek { position_ms } => Some(PlaybackControl::Seek {
            position_ms: position_ms.min(progress.duration_ms),
        }),
        PlaybackControl::SkipIntro => Some(PlaybackControl::SkipIntro),
        PlaybackControl::SkipOutro => Some(PlaybackControl::SkipOutro),
        PlaybackControl::SkipGap => Some(PlaybackControl::SkipGap),
        PlaybackControl::SetGuideVolume { volume } => (options.guide_available
            && volume.is_finite())
        .then(|| PlaybackControl::SetGuideVolume {
            volume: volume.clamp(0.0, 1.0),
        }),
        PlaybackControl::ToggleMic if !options.multiplayer => Some(PlaybackControl::ToggleMic),
        PlaybackControl::ToggleMonitoring if !options.multiplayer => {
            Some(PlaybackControl::ToggleMonitoring)
        }
        PlaybackControl::SelectMic { device_id }
            if !options.multiplayer
                && options
                    .microphones
                    .iter()
                    .any(|microphone| microphone.device_id == device_id) =>
        {
            Some(PlaybackControl::SelectMic { device_id })
        }
        PlaybackControl::SelectTheme { key }
            if options.themes.iter().any(|theme| theme.key == key) =>
        {
            Some(PlaybackControl::SelectTheme { key })
        }
        PlaybackControl::SelectFlavor { key }
            if options.flavor_available
                && options.flavors.iter().any(|flavor| flavor.key == key) =>
        {
            Some(PlaybackControl::SelectFlavor { key })
        }
        PlaybackControl::SelectLyricsVertical { key }
            if options
                .lyrics_vertical
                .iter()
                .any(|option| option.key == key) =>
        {
            Some(PlaybackControl::SelectLyricsVertical { key })
        }
        PlaybackControl::SelectLyricsHorizontal { key }
            if options
                .lyrics_horizontal
                .iter()
                .any(|option| option.key == key) =>
        {
            Some(PlaybackControl::SelectLyricsHorizontal { key })
        }
        PlaybackControl::SetLyricsScale { scale }
            if scale.is_finite() && options.lyrics_scale_min < options.lyrics_scale_max =>
        {
            Some(PlaybackControl::SetLyricsScale {
                scale: scale.clamp(options.lyrics_scale_min, options.lyrics_scale_max),
            })
        }
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
struct PlaybackCommandArgs {
    command: PlaybackCommand,
}

#[derive(Debug, Serialize)]
struct PlaybackCommandRequest {
    command: PlaybackCommand,
}

#[derive(Debug)]
pub struct CommandError {
    status: u16,
    message: String,
}

impl CommandError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            message: message.into(),
        }
    }

    fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: 403,
            message: message.into(),
        }
    }

    fn too_many_requests(message: impl Into<String>) -> Self {
        Self {
            status: 429,
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            status: 500,
            message: message.into(),
        }
    }

    pub fn status(&self) -> u16 {
        self.status
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

type ApiError = CommandError;
type CmdResult = Result<Value, CommandError>;

#[derive(Clone)]
struct EventEmitter(Arc<dyn CommandRuntime>);

impl EventEmitter {
    fn emit<T: Serialize>(&self, name: &str, payload: &T) {
        if let Ok(value) = serde_json::to_value(payload) {
            self.0.emit(name, value);
        }
    }

    fn emit_value(&self, name: &str, payload: Value) {
        self.0.emit(name, payload);
    }

    fn allow_directory(&self, path: &Path) -> Result<(), String> {
        self.0.allow_directory(path)
    }
}

pub async fn dispatch(state: CommandState, name: &str, payload: Value) -> CmdResult {
    let events = EventEmitter(state.runtime.clone());

    match name {
        // ── Config ───────────────────────────────────────────────────────
        "load_config" => Ok(serde_json::to_value(AppConfig::load()).map_err(serde_err)?),
        "save_config" => save_config_cmd(&state, events, payload),
        "analyzer_setup_refresh_needed" => Ok(Value::Bool(
            AppConfig::load().analyzer_setup_refresh_needed(),
        )),

        // ── Backgrounds ─────────────────────────────────────────────────
        "add_custom_background_url" => add_custom_background_url_cmd(payload),
        "remove_custom_background" => remove_custom_background_cmd(payload),
        "resolve_custom_background_path" => resolve_custom_background_path_cmd(payload),
        "load_custom_background_shader" => load_custom_background_shader_cmd(payload),

        // ── Cache ────────────────────────────────────────────────────────
        "calculate_cache_stats" => {
            Ok(serde_json::to_value(CacheStats::calculate()).map_err(serde_err)?)
        }
        "clear_videos_command" => {
            app_core::clear_videos();
            Ok(Value::Null)
        }
        "clear_models_command" => {
            app_core::clear_models();
            Ok(Value::Null)
        }
        "clear_all" => {
            app_core::clear_models();
            app_core::clear_videos();
            Ok(Value::Null)
        }
        "read_log" => Ok(Value::String(read_log_tail())),

        // ── Profile ──────────────────────────────────────────────────────
        "load_profiles" => {
            let args: OwnerArgs = serde_json::from_value(payload).unwrap_or_default();
            let view = ProfileStore::load().view_for(args.owner.as_deref());
            Ok(serde_json::to_value(view).map_err(serde_err)?)
        }
        "create_profile" => {
            let args: ProfileArgs = deserialize(payload)?;
            let mut store = ProfileStore::load();
            store
                .create_profile(args.name, args.owner.as_deref())
                .map_err(|_| ApiError::bad_request("That profile name is already taken."))?;
            Ok(Value::Null)
        }
        "switch_profile" => {
            let args: ProfileArgs = deserialize(payload)?;
            let mut store = ProfileStore::load();
            store.switch_profile(&args.name, args.owner.as_deref());
            Ok(Value::Null)
        }
        "delete_profile" => {
            let args: ProfileArgs = deserialize(payload)?;
            let mut store = ProfileStore::load();
            store.delete_profile(&args.name, args.owner.as_deref());
            Ok(Value::Null)
        }
        "add_score" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                song_hash: String,
                score: u32,
                profile: Option<String>,
                owner: Option<String>,
            }
            let args: Args = deserialize(payload)?;
            let mut store = ProfileStore::load();
            store.add_score(
                &args.song_hash,
                args.score,
                args.profile.as_deref(),
                args.owner.as_deref(),
            );
            Ok(Value::Null)
        }
        "add_singer_score" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                song_hash: String,
                score: u32,
                singer: String,
            }
            let args: Args = deserialize(payload)?;
            let mut store = ProfileStore::load();
            store.add_singer_score(&args.song_hash, args.score, &args.singer);
            Ok(Value::Null)
        }

        // ── Playback queue ───────────────────────────────────────────────
        "load_playback_queue" => {
            let entries = state.playback_queue.entries().map_err(ApiError::internal)?;
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "add_playback_queue_entry" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                #[serde(default)]
                source_id: Option<String>,
                tempo: f64,
                key_offset: i32,
                #[serde(default)]
                add_to_front: bool,
            }
            let args: Args = deserialize(payload)?;
            let entries = state
                .playback_queue
                .add(
                    &args.file_hash,
                    args.source_id.as_deref(),
                    args.tempo,
                    args.key_offset,
                    args.add_to_front,
                )
                .map_err(ApiError::bad_request)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "move_playback_queue_entry" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                id: String,
                target_index: usize,
            }
            let args: Args = deserialize(payload)?;
            let entries = state
                .playback_queue
                .move_entry(&args.id, args.target_index)
                .map_err(ApiError::bad_request)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "remove_playback_queue_entry" => {
            #[derive(Deserialize)]
            struct Args {
                id: String,
            }
            let args: Args = deserialize(payload)?;
            let entries = state
                .playback_queue
                .remove(&args.id)
                .map_err(ApiError::internal)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "clear_playback_queue" => {
            let entries = state.playback_queue.clear().map_err(ApiError::internal)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }

        // ── Playback control ─────────────────────────────────────────────
        "load_playback_status" => {
            Ok(serde_json::to_value(state.playback_status()).map_err(serde_err)?)
        }
        "set_playback_status" => {
            let status: PlaybackStatus = deserialize(payload)?;
            let status = state.set_playback_status(status);
            events.emit("playback-status-changed", &status);
            Ok(Value::Null)
        }
        "request_playback_command" => {
            let args: PlaybackCommandArgs = deserialize(payload)?;
            events.emit(
                "playback-command-requested",
                &PlaybackCommandRequest {
                    command: args.command,
                },
            );
            Ok(Value::Null)
        }
        "request_queue_playback" => {
            // The phone may name the singers; the host resolves microphones.
            events.emit_value("playback-queue-play-requested", payload);
            Ok(Value::Null)
        }
        "load_playback_progress" => {
            Ok(serde_json::to_value(state.playback_progress()).map_err(serde_err)?)
        }
        "set_playback_progress" => {
            let progress: PlaybackProgress = deserialize(payload)?;
            let progress = state.set_playback_progress(progress);
            events.emit("playback-progress-changed", &progress);
            Ok(Value::Null)
        }
        "load_playback_options" => {
            Ok(serde_json::to_value(state.playback_options()).map_err(serde_err)?)
        }
        "set_playback_options" => {
            let options: PlaybackOptions = deserialize(payload)?;
            let options = state.set_playback_options(options);
            events.emit("playback-options-changed", &options);
            Ok(Value::Null)
        }
        "request_playback_control" => {
            let control: PlaybackControl = deserialize(payload)?;
            let control = sanitize_control(
                control,
                &state.playback_options(),
                &state.playback_progress(),
            )
            .ok_or_else(|| ApiError::bad_request("playback control is not available"))?;
            events.emit("playback-control-requested", &control);
            Ok(Value::Null)
        }
        // The phone has no bootstrap payload (it is served by the LAN router),
        // so it asks for the interface language explicitly.
        "load_interface_language" => {
            Ok(serde_json::to_value(AppConfig::load().language).map_err(serde_err)?)
        }
        "load_remote_microphones" => {
            Ok(serde_json::to_value(state.remote_microphones()).map_err(serde_err)?)
        }
        "set_remote_microphones" => {
            #[derive(Deserialize)]
            struct Args {
                microphones: Vec<RemoteMicrophone>,
            }
            let Args { microphones } = deserialize(payload)?;
            Ok(
                serde_json::to_value(state.set_remote_microphones(microphones))
                    .map_err(serde_err)?,
            )
        }

        // ── Party ────────────────────────────────────────────────────────
        "load_party" => {
            Ok(serde_json::to_value(state.party.snapshot(&party_rules())).map_err(serde_err)?)
        }
        "set_party_stage" => {
            #[derive(Deserialize)]
            struct Args {
                stage: Option<PartyStage>,
            }
            let Args { stage } = deserialize(payload)?;
            if state.party.set_stage(stage) {
                emit_party(&state, &events);
            }
            Ok(Value::Null)
        }
        "party_join" => {
            #[derive(Deserialize)]
            struct Args {
                pin: String,
                name: String,
            }
            let args: Args = deserialize(payload)?;
            let ticket = state
                .party
                .join(&party_rules(), &args.pin, &args.name)
                .map_err(party_err)?;
            emit_party(&state, &events);
            Ok(serde_json::to_value(ticket).map_err(serde_err)?)
        }
        "party_resume" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
                #[serde(default)]
                name: Option<String>,
            }
            let args: Args = deserialize(payload)?;
            let (guest, renamed) = state
                .party
                .resume(&party_rules(), &args.token, args.name.as_deref())
                .map_err(party_err)?;
            if renamed {
                emit_party(&state, &events);
            }
            Ok(serde_json::to_value(guest).map_err(serde_err)?)
        }
        "party_leave" => {
            let args: PartyTokenArgs = deserialize(payload)?;
            if state.party.leave(&args.token) {
                emit_party(&state, &events);
            }
            Ok(Value::Null)
        }
        "party_queue_add" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                token: String,
                file_hash: String,
            }
            let args: Args = deserialize(payload)?;
            let (guest, _) = party_guest(&state, &args.token)?;
            let entries = state
                .playback_queue
                .add_requested(&args.file_hash, guest)
                .map_err(ApiError::bad_request)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "party_queue_remove" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
                id: String,
            }
            let args: Args = deserialize(payload)?;
            let (guest, rules) = party_guest(&state, &args.token)?;
            let entries = if rules.allow_guest_controls {
                state
                    .playback_queue
                    .remove(&args.id)
                    .map_err(ApiError::internal)?
            } else {
                state
                    .playback_queue
                    .remove_requested(&args.id, &guest.id)
                    .map_err(ApiError::bad_request)?
            };
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "party_queue_move" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                token: String,
                id: String,
                target_index: usize,
            }
            let args: Args = deserialize(payload)?;
            party_controller(&state, &args.token)?;
            let entries = state
                .playback_queue
                .move_entry(&args.id, args.target_index)
                .map_err(ApiError::bad_request)?;
            events.emit("playback-queue-changed", &entries);
            Ok(serde_json::to_value(entries).map_err(serde_err)?)
        }
        "party_playback_command" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
                command: PartyCommand,
            }
            let args: Args = deserialize(payload)?;
            party_controller(&state, &args.token)?;
            let playing = state.playback_status().active;
            let waiting = state.playback_queue.entries().map_err(ApiError::internal)?;
            let command = match args.command {
                PartyCommand::Start if playing => {
                    return Err(ApiError::bad_request("a song is already playing"));
                }
                PartyCommand::Start if waiting.is_empty() => {
                    return Err(ApiError::bad_request("no song is waiting"));
                }
                PartyCommand::Start => PlaybackCommand::Next,
                _ if !playing => return Err(ApiError::bad_request("nothing is playing")),
                PartyCommand::Pause => PlaybackCommand::Pause,
                PartyCommand::Resume => PlaybackCommand::Resume,
                // With nothing waiting, skipping ends the song instead.
                PartyCommand::Skip if waiting.is_empty() => PlaybackCommand::Exit,
                PartyCommand::Skip => PlaybackCommand::Next,
            };
            events.emit(
                "playback-command-requested",
                &PlaybackCommandRequest { command },
            );
            Ok(Value::Null)
        }
        "party_reaction" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
                reaction: PartyReaction,
            }
            let args: Args = deserialize(payload)?;
            if !state.playback_status().active {
                return Err(ApiError::bad_request("nothing is playing"));
            }
            state
                .party
                .react(&party_rules(), &args.token, Instant::now())
                .map_err(party_err)?;
            events.emit(
                "party-reaction",
                &PartyReactionEvent {
                    reaction: args.reaction,
                },
            );
            Ok(Value::Null)
        }
        "party_playback_control" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
                control: PlaybackControl,
            }
            let args: Args = deserialize(payload)?;
            party_controller(&state, &args.token)?;
            let control = Some(args.control)
                .filter(guest_may_request)
                .and_then(|control| {
                    sanitize_control(
                        control,
                        &state.playback_options(),
                        &state.playback_progress(),
                    )
                })
                .ok_or_else(|| ApiError::bad_request("playback control is not available"))?;
            events.emit("playback-control-requested", &control);
            Ok(Value::Null)
        }

        // ── Playback session ─────────────────────────────────────────────
        "load_playback_session" => {
            let session = state.playback_sessions.load().map_err(ApiError::internal)?;
            Ok(serde_json::to_value(session).map_err(serde_err)?)
        }
        "save_playback_session" => {
            #[derive(Deserialize)]
            struct Args {
                session: PlaybackSession,
            }
            let args: Args = deserialize(payload)?;
            let session = state
                .playback_sessions
                .save(args.session)
                .map_err(ApiError::internal)?;
            events.emit("playback-session-changed", &session);
            Ok(serde_json::to_value(session).map_err(serde_err)?)
        }

        // ── Scanner ──────────────────────────────────────────────────────
        "trigger_scan" => {
            app_core::start_scan();
            Ok(Value::Null)
        }
        "reconcile_cache" => {
            let summary = tokio::task::spawn_blocking(app_core::reconcile_cache)
                .await
                .map_err(blocking_task_err)?
                .map_err(ApiError::internal)?;
            Ok(serde_json::to_value(summary).map_err(serde_err)?)
        }
        "set_library_source" => {
            #[derive(Deserialize)]
            struct Args {
                source: LibrarySource,
            }
            let args: Args = deserialize(payload)?;
            let config = app_core::set_library_source(args.source).map_err(ApiError::internal)?;
            Ok(serde_json::to_value(config).map_err(serde_err)?)
        }
        "remove_library_source" => {
            #[derive(Deserialize)]
            struct Args {
                id: String,
            }
            let args: Args = deserialize(payload)?;
            let config =
                app_core::remove_library_source(&args.id).map_err(ApiError::bad_request)?;
            Ok(serde_json::to_value(config).map_err(serde_err)?)
        }
        "clear_library_source" => {
            let config = app_core::clear_library_sources().map_err(ApiError::internal)?;
            Ok(serde_json::to_value(config).map_err(serde_err)?)
        }
        "jellyfin_login" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                base_url: String,
                username: String,
                password: String,
            }
            let args: Args = deserialize(payload)?;
            let result =
                app_core::jellyfin_login(&args.base_url, &args.username, &args.password, None)
                    .map_err(|e| ApiError::bad_request(e.to_string()))?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "jellyfin_ping" => {
            Ok(serde_json::to_value(app_core::jellyfin_ping_current()).map_err(serde_err)?)
        }
        "navidrome_login" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                base_url: String,
                username: String,
                password: String,
            }
            let args: Args = deserialize(payload)?;
            let result = app_core::navidrome_login(&args.base_url, &args.username, &args.password)
                .map_err(|e| ApiError::bad_request(e.to_string()))?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "navidrome_ping" => {
            Ok(serde_json::to_value(app_core::navidrome_ping_current()).map_err(serde_err)?)
        }
        "plex_begin_pin" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                #[serde(default)]
                client_id: Option<String>,
            }
            let args: Args = deserialize(payload)?;
            let result =
                tokio::task::spawn_blocking(move || app_core::plex_begin_pin(args.client_id))
                    .await
                    .map_err(blocking_task_err)?
                    .map_err(|error| ApiError::bad_request(error.to_string()))?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "plex_poll_pin" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                pin_id: String,
                client_id: String,
            }
            let args: Args = deserialize(payload)?;
            let result = tokio::task::spawn_blocking(move || {
                app_core::plex_poll_pin(&args.pin_id, &args.client_id)
            })
            .await
            .map_err(blocking_task_err)?
            .map_err(|error| ApiError::bad_request(error.to_string()))?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "plex_manual_login" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                base_url: String,
                access_token: String,
                #[serde(default)]
                client_id: Option<String>,
            }
            let args: Args = deserialize(payload)?;
            let result = tokio::task::spawn_blocking(move || {
                app_core::plex_manual_login(&args.base_url, &args.access_token, args.client_id)
            })
            .await
            .map_err(blocking_task_err)?
            .map_err(|error| ApiError::bad_request(error.to_string()))?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "plex_ping" => {
            let result = tokio::task::spawn_blocking(app_core::plex_ping_current)
                .await
                .map_err(blocking_task_err)?;
            Ok(serde_json::to_value(result).map_err(serde_err)?)
        }
        "load_songs" => {
            #[derive(Deserialize)]
            struct Args {
                params: LoadSongsParams,
            }
            let args: Args = deserialize(payload)?;
            Ok(serde_json::to_value(SongsStore::load(&args.params)).map_err(serde_err)?)
        }
        "load_songs_by_hashes" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hashes: Vec<String>,
            }
            let args: Args = deserialize(payload)?;
            Ok(
                serde_json::to_value(SongsStore::load_by_hashes(&args.file_hashes))
                    .map_err(serde_err)?,
            )
        }
        "load_songs_meta" => Ok(serde_json::to_value(SongsStore::load_meta()).map_err(serde_err)?),
        "load_analysis_queue" => {
            Ok(serde_json::to_value(AnalysisQueue::load()).map_err(serde_err)?)
        }
        "analysis_estimates" => {
            Ok(serde_json::to_value(app_core::analysis_estimates()).map_err(serde_err)?)
        }
        "load_library_menu_items" => {
            let items: LibraryMenuItems = app_core::load_library_menu_items()
                .map_err(|e| ApiError::internal(e.to_string()))?;
            Ok(serde_json::to_value(items).map_err(serde_err)?)
        }
        "song_request_lookup" => song_request_lookup_cmd(payload, Requester::Host).await,
        "song_request_lookup_guest" => song_request_lookup_cmd(payload, Requester::Guest).await,
        "song_request_enqueue" => song_request_enqueue_cmd(&state, payload, Requester::Host),
        "song_request_enqueue_guest" => song_request_enqueue_cmd(&state, payload, Requester::Guest),
        "song_request_queue" => {
            Ok(serde_json::to_value(state.song_requests.snapshot()).map_err(serde_err)?)
        }
        "song_request_delete_song" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
            }
            let args: Args = deserialize(payload)?;
            app_core::delete_requested_song(&args.file_hash).map_err(song_request_err)?;
            Ok(Value::Null)
        }
        "song_request_clear_finished" => {
            state.song_requests.clear_finished();
            Ok(Value::Null)
        }
        "song_request_watches" => {
            Ok(serde_json::to_value(state.song_requests.watched_playlists()).map_err(serde_err)?)
        }
        "song_request_watch" => {
            #[derive(Deserialize)]
            struct Args {
                link: String,
            }
            let args: Args = deserialize(payload)?;
            let watched = state
                .song_requests
                .watch_playlist(&args.link)
                .map_err(song_request_err)?;
            Ok(serde_json::to_value(watched).map_err(serde_err)?)
        }
        "song_request_unwatch" => {
            let args: WatchedPlaylistArgs = deserialize(payload)?;
            state.song_requests.unwatch_playlist(&args.id);
            Ok(Value::Null)
        }
        "song_request_watch_check" => {
            let args: WatchedPlaylistArgs = deserialize(payload)?;
            state
                .song_requests
                .check_watched_playlist(&args.id)
                .map_err(song_request_err)?;
            Ok(Value::Null)
        }

        // ── Analyzer ─────────────────────────────────────────────────────
        "enqueue" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::enqueue(args.target).map_err(ApiError::internal)?,
            ))
        }
        "prioritize_analysis" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::prioritize_analysis(args.target).map_err(ApiError::internal)?,
            ))
        }
        "cancel_analysis" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::cancel_analysis(args.target).map_err(ApiError::internal)?,
            ))
        }
        "reanalyze_all" => {
            #[derive(Deserialize)]
            struct Args {
                filters: app_core::LibraryMenuFilters,
                #[serde(default)]
                full: bool,
            }
            let args: Args = deserialize(payload)?;
            app_core::reanalyze_all(&args.filters, args.full);
            Ok(Value::Null)
        }
        "delete_song_cache" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::delete_cache(args.target).map_err(ApiError::internal)?,
            ))
        }
        "reanalyze_transcript" => {
            let args: SongTargetLanguageArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::reanalyze_transcript(args.target, args.language)
                    .map_err(ApiError::internal)?,
            ))
        }
        "reanalyze_full" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::reanalyze_full(args.target).map_err(ApiError::internal)?,
            ))
        }
        "realign" => {
            let args: SongTargetLanguageArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::realign(args.target, args.language).map_err(ApiError::internal)?,
            ))
        }
        "reanalyze_force_transcribe" => {
            let args: SongTargetArgs = deserialize(payload)?;
            Ok(Value::from(
                app_core::reanalyze_force_transcribe(args.target).map_err(ApiError::internal)?,
            ))
        }
        "refresh_metadata" => {
            let args: SongTargetArgs = deserialize(payload)?;
            let count =
                tokio::task::spawn_blocking(move || app_core::refresh_metadata(args.target))
                    .await
                    .map_err(|e| ApiError::internal(e.to_string()))?
                    .map_err(ApiError::internal)?;
            Ok(Value::from(count))
        }
        "shift_key" => shift_key_cmd(events, payload),
        "shift_tempo" => shift_tempo_cmd(events, payload),

        // ── Lyrics ───────────────────────────────────────────────────────
        "load_lyrics" => {
            let args: FileHashArgs = deserialize(payload)?;
            Ok(serde_json::to_value(load_lyrics_file(&args.file_hash)).map_err(serde_err)?)
        }
        "search_lrclib_lyrics" => {
            let args: FileHashArgs = deserialize(payload)?;
            let candidates =
                tokio::task::spawn_blocking(move || search_lrclib_for_hash(&args.file_hash))
                    .await
                    .map_err(blocking_task_err)?;
            Ok(serde_json::to_value(candidates).map_err(serde_err)?)
        }
        "save_lyrics" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                lines: Vec<String>,
            }
            let args: Args = deserialize(payload)?;
            save_lyrics_and_realign(&args.file_hash, args.lines).map_err(ApiError::bad_request)?;
            Ok(Value::Null)
        }
        "provide_lrc" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                lrc_text: String,
                separate_stems: bool,
            }
            let args: Args = deserialize(payload)?;
            app_core::provide_lrc(&args.file_hash, &args.lrc_text, args.separate_stems)
                .map_err(ApiError::bad_request)?;
            Ok(Value::Null)
        }
        "apply_timed_lyrics" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                lrc_text: String,
            }
            let args: Args = deserialize(payload)?;
            app_core::apply_timed_lyrics(&args.file_hash, &args.lrc_text)
                .map_err(ApiError::bad_request)?;
            Ok(Value::Null)
        }
        "align_lrc_lyrics" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                lrc_text: String,
            }
            let args: Args = deserialize(payload)?;
            app_core::align_lrc_lyrics(&args.file_hash, &args.lrc_text)
                .map_err(ApiError::bad_request)?;
            Ok(Value::Null)
        }
        "load_sidecar_lrc" => {
            let args: FileHashArgs = deserialize(payload)?;
            let sidecar = tokio::task::spawn_blocking(move || load_sidecar_lrc(&args.file_hash))
                .await
                .map_err(blocking_task_err)?;
            Ok(serde_json::to_value(sidecar).map_err(serde_err)?)
        }

        // ── Playback ─────────────────────────────────────────────────────
        "load_transcript" => {
            let args: FileHashArgs = deserialize(payload)?;
            app_core::load_transcript(&args.file_hash)
                .map_err(|e| ApiError::internal(e.to_string()))
        }
        "get_audio_paths" => {
            let args: FileHashArgs = deserialize(payload)?;
            Ok(
                serde_json::to_value(app_core::get_audio_paths(&args.file_hash))
                    .map_err(serde_err)?,
            )
        }
        "get_audio_paths_client_mp3" => {
            let args: FileHashArgs = deserialize(payload)?;
            Ok(
                serde_json::to_value(app_core::get_audio_paths_client_mp3(&args.file_hash))
                    .map_err(serde_err)?,
            )
        }
        "ensure_mp3_stems" => ensure_mp3_stems_cmd(events, payload),
        "warm_stems_cache" => Ok(Value::Bool(app_core::warm_stems_cache_background())),
        "warm_server_pcm_cache" => Ok(Value::Bool(app_core::warm_server_pcm_cache_background())),
        "get_playback_warmup_status" => {
            Ok(serde_json::to_value(app_core::playback_warmup_status()).map_err(serde_err)?)
        }
        "ensure_playable_source_video" => {
            let args: FileHashArgs = deserialize(payload)?;
            let path = app_core::ensure_playable_source_video(&args.file_hash)
                .ok()
                .flatten();
            Ok(serde_json::to_value(path).map_err(serde_err)?)
        }
        "export_song_nge" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                file_hash: String,
                #[serde(default)]
                dest_dir: Option<String>,
            }
            let args: Args = deserialize(payload)?;
            let dest_dir = state
                .runtime
                .resolve_export_directory(args.dest_dir.as_deref().map(Path::new))
                .map_err(ApiError::bad_request)?;
            let path = tokio::task::spawn_blocking(move || {
                app_core::export_song_nge(&args.file_hash, &dest_dir)
            })
            .await
            .map_err(blocking_task_err)?
            .map_err(|error| ApiError::bad_request(error.to_string()))?;
            Ok(Value::String(path.to_string_lossy().into_owned()))
        }
        "fetch_pixabay_videos" => fetch_pixabay_videos_cmd(events, payload),

        // ── Vendor ───────────────────────────────────────────────────────
        "is_ready" => Ok(Value::Bool(app_core::is_ready())),
        "trigger_setup" => vendor::trigger_setup(events, payload),

        _ => Err(CommandError {
            status: 404,
            message: format!("unknown command {name}"),
        }),
    }
}

#[derive(Deserialize)]
struct PartyTokenArgs {
    token: String,
}

/// Transport actions a party guest may request. Leaving the playback surface
/// stays with the host.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum PartyCommand {
    Pause,
    Resume,
    Skip,
    /// Start the waiting song now instead of after the party screen's countdown.
    Start,
}

#[derive(Debug, Clone, Copy, Serialize)]
struct PartyReactionEvent {
    reaction: PartyReaction,
}

/// Guests share the room's sound and picture, not the singer's microphone or
/// position in the song.
fn guest_may_request(control: &PlaybackControl) -> bool {
    matches!(
        control,
        PlaybackControl::SkipIntro
            | PlaybackControl::SkipOutro
            | PlaybackControl::SkipGap
            | PlaybackControl::SetGuideVolume { .. }
            | PlaybackControl::SelectTheme { .. }
            | PlaybackControl::SelectFlavor { .. }
            | PlaybackControl::SelectLyricsVertical { .. }
            | PlaybackControl::SelectLyricsHorizontal { .. }
            | PlaybackControl::SetLyricsScale { .. }
    )
}

fn party_rules() -> PartyRules {
    PartyRules::from_config(&AppConfig::load())
}

fn party_err(error: PartyError) -> ApiError {
    match error {
        PartyError::Disabled
        | PartyError::NotJoined
        | PartyError::ControlsDisabled
        | PartyError::NotRequester
        | PartyError::ReactionsDisabled => ApiError::forbidden(error.code()),
        PartyError::ReactionsTooFast => ApiError::too_many_requests(error.code()),
        PartyError::InvalidPin | PartyError::NameRequired | PartyError::AlreadyQueued => {
            ApiError::bad_request(error.code())
        }
    }
}

fn party_guest(state: &CommandState, token: &str) -> Result<(PartyGuest, PartyRules), ApiError> {
    let rules = party_rules();
    let guest = state.party.guest(&rules, token).map_err(party_err)?;

    Ok((guest, rules))
}

/// A guest who may also steer the queue order and playback.
fn party_controller(state: &CommandState, token: &str) -> Result<PartyGuest, ApiError> {
    let (guest, rules) = party_guest(state, token)?;
    if !rules.allow_guest_controls {
        return Err(party_err(PartyError::ControlsDisabled));
    }

    Ok(guest)
}

fn emit_party(state: &CommandState, events: &EventEmitter) {
    events.emit("party-changed", &state.party.snapshot(&party_rules()));
}

fn read_log_tail() -> String {
    const MAX_BYTES: u64 = 64 * 1024;

    let path = app_core::default_nightingale_dir().join("nightingale.log");
    let Ok(mut file) = std::fs::File::open(path) else {
        return String::new();
    };

    let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if len > MAX_BYTES && file.seek(SeekFrom::Start(len - MAX_BYTES)).is_err() {
        return String::new();
    }

    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return String::new();
    }

    let text = String::from_utf8_lossy(&bytes);
    // Drop the partial first line of a tail read and a line still being written.
    let text = if len > MAX_BYTES {
        text.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        &text
    };

    text.rfind('\n')
        .map_or(text, |end| &text[..=end])
        .to_string()
}

fn serde_err(e: serde_json::Error) -> ApiError {
    ApiError::internal(format!("serialise: {e}"))
}

fn blocking_task_err(error: tokio::task::JoinError) -> ApiError {
    ApiError::internal(format!("blocking command failed: {error}"))
}

fn deserialize<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|e| ApiError::bad_request(format!("invalid args: {e}")))
}

/// Whose profiles a profile command acts on. Adapters with accounts set
/// `owner`; without it the shared profiles are used.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnerArgs {
    owner: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileArgs {
    name: String,
    owner: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileHashArgs {
    file_hash: String,
}

#[derive(Deserialize)]
struct SongTargetArgs {
    target: SongTarget,
}

#[derive(Deserialize)]
struct SongTargetLanguageArgs {
    target: SongTarget,
    #[serde(default)]
    language: Option<String>,
}

#[derive(Deserialize)]
struct SaveConfigArgs {
    config: AppConfig,
}

fn song_request_err(error: SongRequestError) -> ApiError {
    match error {
        SongRequestError::Invalid(message) | SongRequestError::Unavailable(message) => {
            ApiError::bad_request(message)
        }
        SongRequestError::Failed(message) => ApiError::internal(message),
    }
}

#[derive(Deserialize)]
struct WatchedPlaylistArgs {
    id: String,
}

async fn song_request_lookup_cmd(payload: Value, requester: Requester) -> CmdResult {
    #[derive(Deserialize)]
    struct Args {
        query: String,
    }
    let args: Args = deserialize(payload)?;
    let result =
        tokio::task::spawn_blocking(move || app_core::lookup_song_request(&args.query, requester))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?
            .map_err(song_request_err)?;
    serde_json::to_value(result).map_err(serde_err)
}

fn song_request_enqueue_cmd(
    state: &CommandState,
    payload: Value,
    requester: Requester,
) -> CmdResult {
    #[derive(Deserialize)]
    struct Args {
        tracks: Vec<RequestTrack>,
    }
    let args: Args = deserialize(payload)?;
    let outcome = state
        .song_requests
        .enqueue(args.tracks, requester)
        .map_err(song_request_err)?;
    serde_json::to_value(outcome).map_err(serde_err)
}

fn save_config_cmd(state: &CommandState, events: EventEmitter, payload: Value) -> CmdResult {
    let SaveConfigArgs { mut config } = deserialize(payload)?;
    let current = AppConfig::load();
    let was_auto_analyze = current.auto_analyze();
    config.desktop_window = current.desktop_window;
    config.playback_window = current.playback_window;
    config.save();
    events.0.set_monitor_gain(config.mic_monitor_gain());
    events.0.set_monitor_echo(config.mic_echo());
    emit_party(state, &events);
    if config.auto_analyze() && !was_auto_analyze {
        let _ = app_core::enqueue(SongTarget::Filter {
            filters: Box::new(app_core::LibraryMenuFilters::default()),
        });
    }
    serde_json::to_value(config).map_err(serde_err)
}

#[derive(Deserialize)]
struct AddCustomBackgroundUrlArgs {
    name: String,
    url: String,
}

fn add_custom_background_url_cmd(payload: Value) -> CmdResult {
    let args: AddCustomBackgroundUrlArgs = deserialize(payload)?;
    let config =
        app_core::add_custom_background_url(args.name, args.url).map_err(ApiError::bad_request)?;
    serde_json::to_value(config).map_err(serde_err)
}

#[derive(Deserialize)]
struct CustomBackgroundIdArgs {
    id: String,
}

fn remove_custom_background_cmd(payload: Value) -> CmdResult {
    let args: CustomBackgroundIdArgs = deserialize(payload)?;
    let config = app_core::remove_custom_background(&args.id).map_err(ApiError::bad_request)?;
    serde_json::to_value(config).map_err(serde_err)
}

fn resolve_custom_background_path_cmd(payload: Value) -> CmdResult {
    let args: CustomBackgroundIdArgs = deserialize(payload)?;
    let path = app_core::resolve_custom_background_path(&args.id).map_err(ApiError::bad_request)?;
    serde_json::to_value(path).map_err(serde_err)
}

fn load_custom_background_shader_cmd(payload: Value) -> CmdResult {
    let args: CustomBackgroundIdArgs = deserialize(payload)?;
    let source =
        app_core::load_custom_background_shader(&args.id).map_err(ApiError::bad_request)?;
    serde_json::to_value(source).map_err(serde_err)
}

fn shift_key_cmd(events: EventEmitter, payload: Value) -> CmdResult {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        file_hash: String,
        key: String,
        pitch_ratio: f64,
        key_offset: i32,
    }
    let args: Args = deserialize(payload)?;
    std::thread::spawn(move || {
        let payload =
            shift_key_done_payload(args.file_hash, args.key, args.pitch_ratio, args.key_offset);
        events.emit("shift-key-done", &payload);
    });
    Ok(Value::Null)
}

fn shift_tempo_cmd(events: EventEmitter, payload: Value) -> CmdResult {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        file_hash: String,
        tempo: f64,
    }
    let args: Args = deserialize(payload)?;
    std::thread::spawn(move || {
        let payload = shift_tempo_done_payload(args.file_hash, args.tempo);
        events.emit("shift-tempo-done", &payload);
    });
    Ok(Value::Null)
}

fn ensure_mp3_stems_cmd(events: EventEmitter, payload: Value) -> CmdResult {
    let args: FileHashArgs = deserialize(payload)?;
    std::thread::spawn(move || {
        events.emit(
            "stems-ready",
            &ensure_mp3_stems_ready_payload(args.file_hash),
        );
    });
    Ok(Value::Null)
}

fn fetch_pixabay_videos_cmd(events: EventEmitter, payload: Value) -> CmdResult {
    #[derive(Deserialize)]
    struct Args {
        flavor: String,
    }
    let args: Args = deserialize(payload)?;
    let cached = app_core::get_cached_pixabay_videos(&args.flavor);

    let flavor_for_thread = args.flavor.clone();
    let events_clone = events.clone();
    std::thread::spawn(move || {
        let flavor_for_emit = flavor_for_thread.clone();
        app_core::download_pixabay_videos(&flavor_for_thread, move |path, evicted_path| {
            events_clone.emit(
                "pixabay-video-downloaded",
                &PixabayVideoDownloaded::new(flavor_for_emit.clone(), path, evicted_path),
            );
        });
    });

    Ok(json!(cached))
}
