//! Extra line-timed lyric versions from Kugou and QQ Music. Both are unofficial
//! public endpoints, so every failure is treated as "nothing found" and the
//! versions only ever compete with the LRCLIB lyrics on fit against the vocals.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use tracing::{info, warn};
use ureq::Agent;

use crate::song::Song;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const USER_AGENT: &str = "Mozilla/5.0";

/// These catalogues hold many edits of a song; only a recording this close in
/// length is worth comparing.
const DURATION_TOLERANCE_SECS: f64 = 2.0;
const VERSIONS_PER_SOURCE: usize = 2;
const TITLE_PREFIX_CHARS: usize = 6;

/// Credits sit at the top of these lyrics as timed lines ("Lyrics by：…").
const CREDIT_LABEL_MAX_CHARS: usize = 25;

/// Shorter than this is a placeholder (e.g. an "instrumental" notice), not lyrics.
const MIN_LYRIC_LINES: usize = 5;

/// Both catalogues mask swear words ("f**k"); such a version is not what is sung.
const MASKED_WORD: &str = "**";

#[derive(Deserialize)]
struct KugouSearch {
    #[serde(default)]
    candidates: Vec<KugouCandidate>,
}

#[derive(Deserialize)]
struct KugouCandidate {
    id: serde_json::Value,
    #[serde(default)]
    accesskey: String,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    song: String,
}

#[derive(Deserialize)]
struct KugouLyrics {
    #[serde(default)]
    content: String,
}

#[derive(Deserialize, Default)]
struct QqSearch {
    #[serde(default)]
    data: QqSearchData,
}

#[derive(Deserialize, Default)]
struct QqSearchData {
    #[serde(default)]
    song: QqSongList,
}

#[derive(Deserialize, Default)]
struct QqSongList {
    #[serde(default)]
    list: Vec<QqSong>,
}

#[derive(Deserialize)]
struct QqSong {
    #[serde(default)]
    songmid: String,
    #[serde(default)]
    songname: String,
    #[serde(default)]
    interval: f64,
}

#[derive(Deserialize)]
struct QqLyrics {
    #[serde(default)]
    lyric: String,
}

struct Query<'a> {
    title: &'a str,
    artist: &'a str,
    duration_secs: f64,
    title_prefix: String,
}

impl Query<'_> {
    fn matches(&self, title: &str, duration_secs: f64) -> bool {
        (duration_secs - self.duration_secs).abs() <= DURATION_TOLERANCE_SECS
            && comparable(title).starts_with(&self.title_prefix)
    }
}

pub(crate) fn comparable(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn get_json<T: DeserializeOwned>(agent: &Agent, url: &str, referer: &str) -> Option<T> {
    let mut response = agent
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", referer)
        .call()
        .ok()?;
    response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES)
        .read_json()
        .ok()
}

fn timed_text(line: &str) -> Option<&str> {
    let mut rest = line.trim();
    let mut stamped = false;
    while let Some(after) = rest.strip_prefix('[') {
        let (tag, tail) = after.split_once(']')?;
        if !tag.starts_with(|c: char| c.is_ascii_digit()) {
            return None;
        }
        stamped = true;
        rest = tail;
    }
    stamped.then(|| rest.trim())
}

fn is_credit(text: &str, first: bool) -> bool {
    let labelled = text
        .char_indices()
        .take(CREDIT_LABEL_MAX_CHARS)
        .any(|(_, c)| c == ':' || c == '：');
    labelled || (first && text.contains(" - "))
}

/// Drops the leading title and credit lines and rejects versions with masked
/// words. Line timings are kept exactly as served.
fn clean_lrc(raw: &str) -> Option<String> {
    let text = raw.replace("&apos;", "'");
    if text.contains(MASKED_WORD) {
        return None;
    }

    let mut kept: Vec<&str> = Vec::new();
    let mut lyric_lines = 0;
    let mut in_header = true;
    let mut first = true;
    for line in text.lines() {
        let Some(content) = timed_text(line) else {
            continue;
        };
        if in_header && !content.is_empty() {
            if is_credit(content, first) {
                first = false;
                continue;
            }
            in_header = false;
        }
        if !content.is_empty() {
            lyric_lines += 1;
        }
        kept.push(line.trim());
    }
    (lyric_lines >= MIN_LYRIC_LINES).then(|| kept.join("\n"))
}

fn kugou_versions(agent: &Agent, query: &Query<'_>) -> Vec<String> {
    const REFERER: &str = "https://www.kugou.com/";
    let keyword = format!("{} - {}", query.artist, query.title);
    let search = format!(
        "https://krcs.kugou.com/search?ver=1&man=yes&client=pc&keyword={}&duration={}&hash=",
        urlencoding::encode(&keyword),
        (query.duration_secs * 1000.0).round()
    );
    let Some(found) = get_json::<KugouSearch>(agent, &search, REFERER) else {
        warn!("[lyrics] Kugou search failed");
        return Vec::new();
    };

    found
        .candidates
        .iter()
        .filter(|candidate| query.matches(&candidate.song, candidate.duration / 1000.0))
        .filter_map(|candidate| {
            let id = match &candidate.id {
                serde_json::Value::String(id) => id.clone(),
                serde_json::Value::Number(id) => id.to_string(),
                _ => return None,
            };
            let url = format!(
                "https://lyrics.kugou.com/download?ver=1&client=pc&id={}&accesskey={}&fmt=lrc&charset=utf8",
                urlencoding::encode(&id),
                urlencoding::encode(&candidate.accesskey)
            );
            let lyrics = get_json::<KugouLyrics>(agent, &url, REFERER)?;
            let bytes = STANDARD.decode(lyrics.content.trim()).ok()?;
            clean_lrc(&String::from_utf8(bytes).ok()?)
        })
        .take(VERSIONS_PER_SOURCE)
        .collect()
}

fn qq_versions(agent: &Agent, query: &Query<'_>) -> Vec<String> {
    const REFERER: &str = "https://y.qq.com/";
    let keyword = format!("{} {}", query.artist, query.title);
    let search = format!(
        "https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=8&w={}",
        urlencoding::encode(&keyword)
    );
    let Some(found) = get_json::<QqSearch>(agent, &search, REFERER) else {
        warn!("[lyrics] QQ Music search failed");
        return Vec::new();
    };

    found
        .data
        .song
        .list
        .iter()
        .filter(|song| query.matches(&song.songname, song.interval))
        .filter_map(|song| {
            let url = format!(
                "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&nobase64=1&songmid={}",
                urlencoding::encode(&song.songmid)
            );
            clean_lrc(&get_json::<QqLyrics>(agent, &url, REFERER)?.lyric)
        })
        .take(VERSIONS_PER_SOURCE)
        .collect()
}

/// LRC texts of the song from Kugou and QQ Music, interleaved so each source
/// gets a turn before either gets a second one.
pub(crate) fn timed_versions(song: &Song) -> Vec<String> {
    let artist = song
        .artist
        .split([',', '/'])
        .next()
        .unwrap_or_default()
        .trim();
    let title_prefix: String = comparable(&song.title)
        .chars()
        .take(TITLE_PREFIX_CHARS)
        .collect();
    if title_prefix.is_empty() || artist.is_empty() || artist == "Unknown Artist" {
        return Vec::new();
    }

    let config = Agent::config_builder()
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_recv_response(Some(RESPONSE_TIMEOUT))
        .build();
    let agent = Agent::new_with_config(config);
    let query = Query {
        title: &song.title,
        artist,
        duration_secs: song.duration_secs,
        title_prefix,
    };

    let mut kugou = kugou_versions(&agent, &query).into_iter();
    let mut qq = qq_versions(&agent, &query).into_iter();
    info!(
        "[lyrics] Kugou has {} matching versions, QQ Music {}",
        kugou.len(),
        qq.len()
    );

    let mut versions = Vec::new();
    loop {
        let (a, b) = (kugou.next(), qq.next());
        if a.is_none() && b.is_none() {
            return versions;
        }
        versions.extend(a);
        versions.extend(b);
    }
}
