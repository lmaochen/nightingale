use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};
use tracing::{info, warn};
use ts_rs::TS;

use crate::analyzer::{
    enqueue_one, is_usdx_song, mark_stems_only, prepare_lrc_no_stems, update_song_analyzed,
};
use crate::cache::CacheDir;
use crate::library_db;
use crate::lrc::{self, ParsedLrc};
use crate::lyrics_sources;
use crate::song::{Song, SongOrigin, TranscriptSource, read_transcript_meta};
use crate::usdx::decode_text;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LrclibCandidate {
    #[serde(default, alias = "trackName")]
    pub track_name: String,
    #[serde(default, alias = "artistName")]
    pub artist_name: String,
    #[serde(default, alias = "albumName")]
    pub album_name: String,
    #[serde(default, alias = "duration", deserialize_with = "duration_or_zero")]
    pub duration_secs: f64,
    #[serde(skip_deserializing, default)]
    pub lines: Vec<String>,
    /// Raw LRC (line-level synced lyrics) from LRCLIB, when available. Exposed
    /// to the frontend so the editor can offer timed lyrics without alignment.
    /// `alias` (not `rename`) so it deserializes from LRCLIB's `syncedLyrics`
    /// but still serializes as `synced_lyrics` for the frontend type.
    #[serde(default, alias = "syncedLyrics")]
    pub synced_lyrics: Option<String>,
    #[serde(default, rename = "plainLyrics", skip_serializing)]
    #[ts(skip)]
    plain_lyrics: String,
}

fn duration_or_zero<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LyricsFile {
    pub lines: Vec<String>,
    /// Per-line time windows from line-timed LRC, parallel to `lines`. When
    /// present, alignment only places each line's words inside its window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub windows: Option<Vec<LineWindow>>,
}

/// Start and end of a lyric line, in seconds on the original-tempo timeline.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LineWindow {
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SidecarLrcKind {
    Lrc,
    Elrc,
}

impl SidecarLrcKind {
    fn rank(self) -> u8 {
        match self {
            Self::Lrc => 0,
            Self::Elrc => 1,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Lrc => "lrc",
            Self::Elrc => "elrc",
        }
    }
}

/// An `.lrc` / `.elrc` file found next to a local song's audio. `file_name` is
/// the bare basename so the UI can say which file was picked without ever
/// receiving a directory.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SidecarLrc {
    pub text: String,
    pub file_name: String,
    pub kind: SidecarLrcKind,
}

const SIDECAR_LRC_MAX_BYTES: u64 = 1024 * 1024;

/// LRCLIB line timings are only trusted for a recording whose length is this
/// close to the song's; a longer gap usually means a different edit.
const SYNCED_DURATION_TOLERANCE_SECS: f64 = 5.0;

pub(crate) fn lrclib_candidates(song: &Song) -> Vec<LrclibCandidate> {
    let title = &song.title;
    let artist = &song.artist;

    if title.is_empty() || artist == "Unknown Artist" {
        return Vec::new();
    }

    let agent = ureq::Agent::new_with_defaults();

    info!(
        "[lrclib] Searching: \"{title}\" by \"{artist}\" ({:.0}s, album=\"{}\")",
        song.duration_secs, song.album
    );

    let by_fields = format!(
        "https://lrclib.net/api/search?track_name={}&artist_name={}",
        urlencoding::encode(title),
        urlencoding::encode(artist),
    );
    let by_text = format!(
        "https://lrclib.net/api/search?q={}",
        urlencoding::encode(&format!("{artist} {title}")),
    );
    let mut results = lrclib_search(&agent, &by_fields);
    for found in lrclib_search(&agent, &by_text) {
        let listed = results.iter().any(|other| {
            other.synced_lyrics == found.synced_lyrics && other.plain_lyrics == found.plain_lyrics
        });
        if !listed && same_song(&found, song) {
            results.push(found);
        }
    }

    let mut with_lyrics: Vec<_> = results
        .into_iter()
        .filter(|r| {
            !r.plain_lyrics.is_empty()
                || r.synced_lyrics
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
        })
        .collect();

    info!(
        "[lrclib] Search returned {} results with lyrics",
        with_lyrics.len()
    );

    let album_lower = song.album.to_lowercase();
    with_lyrics.sort_by_key(|r| {
        let album_bonus: i64 = if r.album_name.to_lowercase() == album_lower {
            0
        } else {
            5_000
        };
        let duration_penalty = ((r.duration_secs - song.duration_secs).abs() * 10.0) as i64;
        album_bonus + duration_penalty
    });

    let mut candidates: Vec<_> = with_lyrics
        .into_iter()
        .filter_map(with_lyric_lines)
        .collect();
    if let Some(exact) = lrclib_exact_match(&agent, song).and_then(with_lyric_lines) {
        let listed = candidates
            .iter()
            .any(|other| other.synced_lyrics == exact.synced_lyrics && other.lines == exact.lines);
        if !listed {
            candidates.insert(candidates.len().min(1), exact);
        }
    }
    candidates
}

fn with_lyric_lines(mut candidate: LrclibCandidate) -> Option<LrclibCandidate> {
    candidate.lines = candidate
        .plain_lyrics
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    // Normalize empty synced payloads to `None` so the frontend can
    // treat "has LRC" as a simple presence check.
    if candidate
        .synced_lyrics
        .as_deref()
        .is_some_and(|s| s.trim().is_empty())
    {
        candidate.synced_lyrics = None;
    }
    if candidate.lines.is_empty() && candidate.synced_lyrics.is_none() {
        None
    } else {
        Some(candidate)
    }
}

/// LRCLIB's lookup by full track signature. It returns the entry filed for this
/// exact recording, which the title-and-artist search often does not list. It is
/// not reliably the better one, so it joins the list right after the top result.
fn lrclib_exact_match(agent: &ureq::Agent, song: &Song) -> Option<LrclibCandidate> {
    let mut url = format!(
        "https://lrclib.net/api/get?track_name={}&artist_name={}&duration={}",
        urlencoding::encode(&song.title),
        urlencoding::encode(&song.artist),
        song.duration_secs.round()
    );
    if !song.album.is_empty() && song.album != "Unknown Album" {
        url.push_str("&album_name=");
        url.push_str(&urlencoding::encode(&song.album));
    }

    let response = agent
        .get(&url)
        .header("User-Agent", "Nightingale/1.0")
        .call()
        .ok()?;
    let exact: LrclibCandidate = response.into_body().read_json().ok()?;
    info!("[lrclib] Found an entry for this exact recording");
    Some(exact)
}

/// Free-text results can be another song that merely shares words with the
/// query, so they must carry this song's title and one of its artists.
fn same_song(candidate: &LrclibCandidate, song: &Song) -> bool {
    let title = lyrics_sources::comparable(&candidate.track_name);
    let artist = lyrics_sources::comparable(&candidate.artist_name);
    title == lyrics_sources::comparable(&song.title)
        && song
            .artist
            .split([',', '/'])
            .map(lyrics_sources::comparable)
            .any(|name| !name.is_empty() && artist.contains(&name))
}

/// One LRCLIB search. The field search and the free-text search each return a
/// limited page and often list different entries for the same song.
fn lrclib_search(agent: &ureq::Agent, url: &str) -> Vec<LrclibCandidate> {
    let response = match agent
        .get(url)
        .header("User-Agent", "Nightingale/1.0")
        .call()
    {
        Ok(response) => response,
        Err(e) => {
            warn!("[lrclib] Search request failed: {e}");
            return Vec::new();
        }
    };
    match response.into_body().read_json() {
        Ok(results) => results,
        Err(e) => {
            warn!("[lrclib] Failed to parse search results: {e}");
            Vec::new()
        }
    }
}

pub fn search_lrclib_for_hash(file_hash: &str) -> Vec<LrclibCandidate> {
    let Some(song) = library_db::load_song_by_hash(file_hash).ok().flatten() else {
        return Vec::new();
    };
    lrclib_candidates(&song)
}

pub fn load_lyrics_file(file_hash: &str) -> Option<LyricsFile> {
    let cache = CacheDir::new();
    let path = cache.lyrics_path(file_hash);
    if !path.is_file() {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    serde_json::from_slice::<LyricsFile>(&bytes).ok()
}

/// Read-only lookup of a sidecar LRC next to a local song's audio. Nothing is
/// written; the editor decides whether to save the text. Remote origins point
/// `Song.path` at a cache placeholder and USDX songs at their descriptor, so
/// both are skipped. Any failure is treated as "no sidecar".
pub fn load_sidecar_lrc(file_hash: &str) -> Option<SidecarLrc> {
    let song = library_db::load_song_by_hash(file_hash).ok().flatten()?;
    if !matches!(song.origin, SongOrigin::LocalFile) || song.usdx.is_some() {
        return None;
    }

    let parent = song.path.parent()?;
    let stem = song.path.file_stem()?.to_str()?;
    let (path, kind) = find_sidecar(parent, stem)?;

    // A symlinked sidecar must not read outside the song's own directory.
    let canonical_parent = parent.canonicalize().ok()?;
    let canonical_file = path.canonicalize().ok()?;
    if canonical_file.parent()? != canonical_parent.as_path() {
        return None;
    }

    let metadata = std::fs::metadata(&canonical_file).ok()?;
    if !metadata.is_file() || metadata.len() > SIDECAR_LRC_MAX_BYTES {
        return None;
    }

    let bytes = std::fs::read(&canonical_file).ok()?;
    let text = normalize_newlines(&decode_text(&bytes));
    if text.trim().is_empty() {
        return None;
    }

    Some(SidecarLrc {
        text,
        file_name: path.file_name()?.to_str()?.to_string(),
        kind,
    })
}

/// Windows LRC tools commonly write CRLF; the raw text lands in the editor and
/// is sent back on save, so stray returns are normalised here.
fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

fn match_sidecar_name(name: &str, stem: &str) -> Option<(SidecarLrcKind, bool)> {
    let path = Path::new(name);
    let ext = path.extension()?.to_str()?;
    let kind = if ext.eq_ignore_ascii_case("lrc") {
        SidecarLrcKind::Lrc
    } else if ext.eq_ignore_ascii_case("elrc") {
        SidecarLrcKind::Elrc
    } else {
        return None;
    };
    let file_stem = path.file_stem()?.to_str()?;
    if !file_stem.eq_ignore_ascii_case(stem) {
        return None;
    }
    let exact = file_stem == stem && ext == kind.extension();
    Some((kind, exact))
}

/// Case-insensitive sibling lookup so `Song.LRC` still matches on
/// case-sensitive filesystems. Exact-case names win, then `.lrc` over `.elrc`,
/// then name order so `read_dir` ordering never changes the result.
fn find_sidecar(parent: &Path, stem: &str) -> Option<(PathBuf, SidecarLrcKind)> {
    let mut best: Option<((bool, u8, String), PathBuf, SidecarLrcKind)> = None;
    for entry in std::fs::read_dir(parent).ok()?.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        let Some((kind, exact)) = match_sidecar_name(name, stem) else {
            continue;
        };
        // `metadata` follows symlinks; the caller's canonicalize check keeps
        // the target inside the song's directory.
        let path = entry.path();
        if !std::fs::metadata(&path).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let key = (!exact, kind.rank(), name.to_string());
        if best.as_ref().is_none_or(|(current, _, _)| key < *current) {
            best = Some((key, path, kind));
        }
    }
    best.map(|(_, path, kind)| (path, kind))
}

pub fn save_lyrics_and_realign(file_hash: &str, lines: Vec<String>) -> Result<(), String> {
    if is_usdx_song(file_hash) {
        return Err("Cannot edit lyrics for USDX songs".to_string());
    }

    let normalized: Vec<String> = lines
        .into_iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    if normalized.is_empty() {
        return Err("Lyrics cannot be empty".to_string());
    }

    store_lyrics_and_realign(
        file_hash,
        &LyricsFile {
            lines: normalized,
            windows: None,
        },
    )
}

/// Save line-timed LRC and realign it: each line keeps its LRC timing as a
/// window and alignment only times the words inside it.
pub fn align_lrc_lyrics(file_hash: &str, lrc_text: &str) -> Result<(), String> {
    if is_usdx_song(file_hash) {
        return Err("Cannot edit lyrics for USDX songs".to_string());
    }

    let parsed = lrc::parse_lrc(lrc_text)?;

    store_lyrics_and_realign(file_hash, &line_timed_lyrics(&parsed))
}

fn line_timed_lyrics(parsed: &ParsedLrc) -> LyricsFile {
    let (lines, windows) = parsed
        .segments
        .iter()
        .map(|segment| {
            (
                segment.text.clone(),
                LineWindow {
                    start: segment.start,
                    end: segment.end,
                },
            )
        })
        .unzip();

    LyricsFile {
        lines,
        windows: Some(windows),
    }
}

fn store_lyrics_and_realign(file_hash: &str, lyrics: &LyricsFile) -> Result<(), String> {
    let cache = CacheDir::new();
    let previous_language = library_db::load_song_by_hash(file_hash)
        .ok()
        .flatten()
        .and_then(|song| song.language);
    write_lyrics_json(&cache, file_hash, lyrics)
        .map_err(|e| format!("Failed to write lyrics file: {e}"))?;

    let _ = std::fs::remove_file(cache.transcript_path(file_hash));
    cache.delete_transcript_variants(file_hash);

    update_song_analyzed(file_hash, false, previous_language, None, None, None);
    enqueue_one(file_hash);
    Ok(())
}

/// Build the transcript JSON (playback shape) from parsed LRC segments.
fn build_lrc_transcript(
    parsed: &ParsedLrc,
    language: Option<&str>,
    key: Option<&str>,
    tempo: f64,
    no_stems: bool,
) -> serde_json::Value {
    serde_json::json!({
        // Leave language null when unknown so it isn't later mistaken for a
        // forced alignment language override (whisperx has no "unknown" model).
        "language": language,
        "source": "lrc",
        "key": key,
        "tempo": tempo,
        "no_stems": no_stems,
        "segments": parsed.segments,
    })
}

fn write_transcript_json(
    cache: &CacheDir,
    file_hash: &str,
    value: &serde_json::Value,
) -> std::io::Result<()> {
    let out = cache.transcript_path(file_hash);
    let json = serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?;
    std::fs::write(&out, json)
}

/// Provide LRC / Enhanced LRC for a not-yet-analyzed song, building the
/// transcript directly and skipping transcription. When `separate_stems` is
/// true, a stems-only analysis pass is queued (guide vocals + karaoke
/// instrumental); otherwise the song plays over its original mix and the guide
/// control is hidden on playback.
pub fn provide_lrc(file_hash: &str, lrc_text: &str, separate_stems: bool) -> Result<(), String> {
    if is_usdx_song(file_hash) {
        return Err("Cannot provide lyrics for USDX songs".to_string());
    }

    let parsed = lrc::parse_lrc(lrc_text)?;

    let Some(song) = library_db::load_song_by_hash(file_hash).ok().flatten() else {
        return Err("Song not found".to_string());
    };

    let cache = CacheDir::new();
    cache.delete_transcript_variants(file_hash);
    let _ = std::fs::remove_file(cache.lyrics_path(file_hash));

    let language = song.language.clone();

    if separate_stems {
        let value = build_lrc_transcript(&parsed, language.as_deref(), None, 1.0, false);
        write_transcript_json(&cache, file_hash, &value)
            .map_err(|e| format!("Failed to write transcript: {e}"))?;
        // Stays not-analyzed until stem separation finishes.
        update_song_analyzed(file_hash, false, language, None, None, None);
        mark_stems_only(file_hash);
        enqueue_one(file_hash);
    } else {
        let value = build_lrc_transcript(&parsed, language.as_deref(), None, 1.0, true);
        write_transcript_json(&cache, file_hash, &value)
            .map_err(|e| format!("Failed to write transcript: {e}"))?;
        // Playing over the original mix needs no separation. Prepare everything
        // synchronously (materialize audio, detect the key) and only then mark
        // the song ready — no status-queue pass, and no transient window where
        // playback assets aren't in place yet.
        prepare_lrc_no_stems(file_hash).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Apply provided timed LRC to an already-analyzed song, rebuilding the
/// transcript directly (no realignment) while keeping the existing stems.
pub fn apply_timed_lyrics(file_hash: &str, lrc_text: &str) -> Result<(), String> {
    if is_usdx_song(file_hash) {
        return Err("Cannot edit lyrics for USDX songs".to_string());
    }

    let parsed = lrc::parse_lrc(lrc_text)?;

    let Some(song) = library_db::load_song_by_hash(file_hash).ok().flatten() else {
        return Err("Song not found".to_string());
    };

    let cache = CacheDir::new();
    let meta = read_transcript_meta(&cache, file_hash);
    // Base (unshifted) key so timings line up with the canonical stems.
    let key = song.key.clone().or(meta.key);
    let no_stems = song.no_stems;

    // Timing changed: drop any tempo-shifted transcript variants and the plain
    // lyrics sidecar, and reset the song back to its base key/tempo.
    cache.delete_transcript_variants(file_hash);
    let _ = std::fs::remove_file(cache.lyrics_path(file_hash));

    let value = build_lrc_transcript(
        &parsed,
        song.language.as_deref(),
        key.as_deref(),
        1.0,
        no_stems,
    );
    write_transcript_json(&cache, file_hash, &value)
        .map_err(|e| format!("Failed to write transcript: {e}"))?;

    let mut updated = song;
    updated.is_analyzed = true;
    updated.transcript_source = Some(TranscriptSource::Lrc);
    updated.key = key;
    updated.override_key = None;
    updated.tempo = 1.0;
    updated.key_offset = 0;
    updated.no_stems = no_stems;
    updated.timing_confidence = None;
    library_db::update_song_fields(file_hash, &updated).map_err(|e| e.to_string())?;

    Ok(())
}

pub(crate) fn write_lyrics_file(
    cache: &CacheDir,
    file_hash: &str,
    lines: &[String],
) -> std::io::Result<PathBuf> {
    write_lyrics_json(
        cache,
        file_hash,
        &LyricsFile {
            lines: lines.to_vec(),
            windows: None,
        },
    )
}

fn write_lyrics_json(
    cache: &CacheDir,
    file_hash: &str,
    lyrics: &LyricsFile,
) -> std::io::Result<PathBuf> {
    write_json(cache, file_hash, lyrics)
}

fn write_json<T: Serialize>(
    cache: &CacheDir,
    file_hash: &str,
    lyrics: &T,
) -> std::io::Result<PathBuf> {
    let out = cache.lyrics_path(file_hash);
    let json = serde_json::to_vec_pretty(lyrics).map_err(std::io::Error::other)?;
    std::fs::write(&out, json)?;
    Ok(out)
}

/// Other line-timed versions of the same song sent along with the fetched
/// lyrics; the analyzer keeps whichever fits the vocals best.
const MAX_LYRICS_ALTERNATIVES: usize = 3;

#[derive(Serialize)]
struct FetchedLyrics<'a> {
    #[serde(flatten)]
    lyrics: &'a LyricsFile,
    #[serde(skip_serializing_if = "<[LyricsAlternative]>::is_empty")]
    alternatives: &'a [LyricsAlternative],
}

#[derive(Serialize)]
struct LyricsAlternative {
    #[serde(flatten)]
    lyrics: LyricsFile,
    /// Timed for a release of another length, such as the album track of a
    /// music video. The analyzer shifts it onto this recording and only keeps
    /// it when it fits the vocals clearly better.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    other_recording: bool,
}

/// Line-timed LRCLIB versions of another length that are compared when no
/// version matches this recording's length.
const MAX_OTHER_RECORDING_ALTERNATIVES: usize = 2;

/// Versions from Kugou and QQ Music compared on top of the LRCLIB ones.
const MAX_OTHER_SOURCE_ALTERNATIVES: usize = 2;

fn add_distinct(
    alternatives: &mut Vec<LyricsFile>,
    primary: &LyricsFile,
    versions: Vec<LyricsFile>,
    limit: usize,
) {
    for version in versions {
        if alternatives.len() >= limit {
            break;
        }
        if !same_timed_lyrics(&version, primary)
            && !alternatives
                .iter()
                .any(|kept| same_timed_lyrics(kept, &version))
        {
            alternatives.push(version);
        }
    }
}

fn same_timed_lyrics(a: &LyricsFile, b: &LyricsFile) -> bool {
    let same_windows = match (&a.windows, &b.windows) {
        (Some(a), Some(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|(a, b)| a.start == b.start && a.end == b.end)
        }
        (None, None) => true,
        _ => false,
    };
    same_windows && a.lines == b.lines
}

/// Removes the lyrics version the analyzer reported from the transcript and
/// returns it; the transcript itself only carries timed segments.
fn take_transcript_lyrics(cache: &CacheDir, file_hash: &str) -> Option<LyricsFile> {
    let path = cache.transcript_path(file_hash);
    let mut transcript: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    let picked = transcript.as_object_mut()?.remove("lyrics")?;
    match serde_json::to_vec_pretty(&transcript) {
        Ok(json) => {
            if let Err(e) = std::fs::write(&path, json) {
                warn!("[lrclib] Failed to rewrite transcript: {e}");
            }
        }
        Err(e) => warn!("[lrclib] Failed to encode transcript: {e}"),
    }
    serde_json::from_value(picked).ok()
}

/// After analysis, keep only the lyrics version the analyzer settled on: the
/// one named in the transcript when an alternative fit the vocals better,
/// otherwise the fetched one. Lyrics without alternatives are left untouched.
pub(crate) fn settle_fetched_lyrics(cache: &CacheDir, file_hash: &str) {
    #[derive(Deserialize)]
    struct Fetched {
        #[serde(flatten)]
        lyrics: LyricsFile,
        #[serde(default)]
        alternatives: Vec<serde_json::Value>,
    }

    let Some(fetched) = std::fs::read(cache.lyrics_path(file_hash))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Fetched>(&bytes).ok())
    else {
        return;
    };
    if fetched.alternatives.is_empty() {
        return;
    }

    let picked = take_transcript_lyrics(cache, file_hash);
    if picked.is_some() {
        info!("[lrclib] Another lyrics version fit the vocals better for {file_hash}");
    }
    if let Err(e) = write_lyrics_json(cache, file_hash, &picked.unwrap_or(fetched.lyrics)) {
        warn!("[lrclib] Failed to settle lyrics: {e}");
    }
}

pub(crate) fn fetch_lrclib_lyrics(song: &Song, cache: &CacheDir) -> Option<PathBuf> {
    let existing = cache.lyrics_path(&song.file_hash);
    if existing.is_file() {
        info!(
            "[lrclib] Using existing lyrics file at {}",
            existing.display()
        );
        return Some(existing);
    }

    let candidates = lrclib_candidates(song);
    let same_length = |candidate: &&LrclibCandidate| {
        (candidate.duration_secs - song.duration_secs).abs() <= SYNCED_DURATION_TOLERANCE_SECS
    };
    let line_timed = |candidate: &LrclibCandidate| {
        let parsed = lrc::parse_lrc(candidate.synced_lyrics.as_deref()?).ok()?;
        Some(line_timed_lyrics(&parsed))
    };
    let mut timed = candidates
        .iter()
        .filter(same_length)
        .filter_map(|candidate| Some((candidate, line_timed(candidate)?)));
    let mut extras = lyrics_sources::timed_versions(song)
        .into_iter()
        .filter_map(|text| lrc::parse_lrc(&text).ok())
        .map(|parsed| line_timed_lyrics(&parsed));

    let picked = timed.next();
    let other_recordings: Vec<LyricsFile> = if picked.is_none() {
        candidates
            .iter()
            .filter(|candidate| !same_length(candidate))
            .filter_map(line_timed)
            .collect()
    } else {
        Vec::new()
    };
    let lyrics = match picked {
        Some((pick, lyrics)) => {
            info!(
                "[lrclib] Picked \"{}\" from \"{}\" (duration {:.0}s, delta {:.1}s)",
                pick.track_name,
                pick.album_name,
                pick.duration_secs,
                (pick.duration_secs - song.duration_secs).abs()
            );
            lyrics
        }
        None => match extras.next() {
            Some(lyrics) => lyrics,
            None => LyricsFile {
                lines: candidates.first()?.lines.clone(),
                windows: None,
            },
        },
    };
    let mut alternatives: Vec<LyricsFile> = Vec::new();
    let others = timed.map(|(_, other)| other).collect::<Vec<_>>();
    add_distinct(&mut alternatives, &lyrics, others, MAX_LYRICS_ALTERNATIVES);
    let limit = alternatives.len() + MAX_OTHER_SOURCE_ALTERNATIVES;
    add_distinct(&mut alternatives, &lyrics, extras.collect(), limit);
    let this_recording = alternatives.len();
    let limit = this_recording + MAX_OTHER_RECORDING_ALTERNATIVES;
    add_distinct(&mut alternatives, &lyrics, other_recordings, limit);
    let alternatives: Vec<LyricsAlternative> = alternatives
        .into_iter()
        .enumerate()
        .map(|(index, lyrics)| LyricsAlternative {
            lyrics,
            other_recording: index >= this_recording,
        })
        .collect();

    info!(
        "[lrclib] Extracted {} lines (line timings: {}), {} other timed versions to compare",
        lyrics.lines.len(),
        lyrics.windows.is_some(),
        alternatives.len()
    );

    let fetched = FetchedLyrics {
        lyrics: &lyrics,
        alternatives: &alternatives,
    };
    match write_json(cache, &song.file_hash, &fetched) {
        Ok(out) => {
            info!("[lrclib] Lyrics saved to {}", out.display());
            Some(out)
        }
        Err(e) => {
            warn!("[lrclib] Failed to write lyrics: {e}");
            None
        }
    }
}
