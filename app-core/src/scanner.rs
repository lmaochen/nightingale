//! Source-agnostic scan dispatcher. File walking and remote-provider sync
//! live in their respective `source` adapters. This module owns:
//!  - resolving the configured `LibrarySource` and instantiating the right adapter
//!  - bumping the cancellation generation
//!  - spawning the scan thread
//!  - reconciling library rows against analyses that landed in a shared cache
//!  - exposing `SongsStore` load/load_meta entry points used by the bridge

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use ts_rs::TS;

use crate::{
    analyzer,
    cache::CacheDir,
    config::AppConfig,
    library_db,
    library_model::{LibraryMenuFilters, LoadSongsParams, SongTarget, SongsMeta, SongsStore},
    song::try_read_transcript_meta,
    source::{ScanContext, active_source_from_config},
};

static AUTO_RESCAN_LOOP_STARTED: AtomicBool = AtomicBool::new(false);
static DOWNTIFY_QUEUE_LOOP_STARTED: AtomicBool = AtomicBool::new(false);
static SCANS_RUNNING: AtomicUsize = AtomicUsize::new(0);

struct ScanRunning;

impl ScanRunning {
    fn start() -> Self {
        SCANS_RUNNING.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for ScanRunning {
    fn drop(&mut self) {
        SCANS_RUNNING.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SongsStore {
    pub fn load_all() -> Self {
        let processed = library_db::load_all_songs().unwrap_or_default();
        let (folder, count) = library_db::read_library_meta().unwrap_or((String::new(), 0));
        let processed_count = processed.len();
        let analyzed_count = processed.iter().filter(|song| song.is_analyzed).count();
        let analysis_busy_count = analyzer::AnalysisQueue::load()
            .entries
            .values()
            .filter(|status| {
                matches!(
                    status,
                    analyzer::QueuedStatus::Queued | analyzer::QueuedStatus::Analyzing(_)
                )
            })
            .count();
        SongsStore {
            count,
            folder,
            processed,
            processed_count,
            analyzed_count,
            analysis_busy_count,
        }
    }

    pub fn load(params: &LoadSongsParams) -> Self {
        library_db::load_songs_page(params).unwrap_or_else(|_| SongsStore {
            count: 0,
            folder: String::new(),
            processed: Vec::new(),
            processed_count: 0,
            analyzed_count: 0,
            analysis_busy_count: 0,
        })
    }

    pub fn load_by_hashes(file_hashes: &[String]) -> Vec<crate::song::Song> {
        library_db::load_songs_by_hashes(file_hashes).unwrap_or_default()
    }

    pub fn load_meta() -> SongsMeta {
        SongsMeta {
            scanning: SCANS_RUNNING.load(Ordering::SeqCst) > 0,
            ..library_db::load_meta_sql().unwrap_or_default()
        }
    }
}

/// Trigger a scan using whatever `LibrarySource` is currently configured.
/// Returns immediately; the scan runs on a background thread.
pub fn start_scan() {
    let scan_generation = library_db::bump_scan_generation();
    let before_hashes = library_db::load_song_hash_strings().unwrap_or_default();

    let source = match active_source_from_config(&AppConfig::load()) {
        Ok(Some(s)) => s,
        Ok(None) => {
            warn!("[scanner] No library source configured; ignoring scan request");
            return;
        }
        Err(e) => {
            warn!("[scanner] Failed to instantiate library source: {e}");
            return;
        }
    };

    let running = ScanRunning::start();

    // If the active source's identity changed (folder → Jellyfin, different
    // Jellyfin server, different folder path) the rows already in the DB
    // belong to a different library and would otherwise stick around — each
    // source's per-scan pruning only touches its own rows. Wipe everything
    // up front so the upcoming scan starts from a clean slate.
    let new_label = source.label();
    let (existing_label, _) = library_db::read_library_meta().unwrap_or_default();
    if existing_label != new_label {
        let _ = library_db::replace_all_songs_sorted(&[]);
        let _ = library_db::analysis_queue_clear();
        let _ = library_db::update_library_meta(&new_label, 0);
    }

    std::thread::spawn(move || {
        let cache = CacheDir::new();
        let ctx = ScanContext {
            generation: scan_generation,
            cache: &cache,
        };
        let scanned = source.scan(&ctx);
        drop(running);
        if let Err(e) = scanned {
            warn!("[scanner] Scan failed: {e}");
            return;
        }

        if !library_db::scan_generation_is_current(scan_generation) {
            return;
        }

        let config = AppConfig::load();
        if config.auto_analyze() {
            let _ = analyzer::enqueue(SongTarget::Filter {
                filters: LibraryMenuFilters::default(),
            });
        }

        if !config.auto_analyze_new_content() {
            return;
        }

        let after_hashes = library_db::load_song_hash_strings().unwrap_or_default();
        let mut newly_discovered: Vec<String> =
            after_hashes.difference(&before_hashes).cloned().collect();
        newly_discovered.sort_unstable();

        if !newly_discovered.is_empty() {
            info!(
                "[scanner] Auto-enqueueing {} newly discovered item(s) for analysis",
                newly_discovered.len()
            );
            for file_hash in newly_discovered {
                analyzer::enqueue_one(&file_hash);
            }
        }
    });
}

/// Background supervisor that checks `AppConfig.auto_rescan_seconds` and
/// periodically triggers scans when enabled. Runs in both desktop and web
/// server mode because both call `app_core::startup()`.
pub(crate) fn ensure_auto_rescan_loop() {
    if AUTO_RESCAN_LOOP_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    std::thread::spawn(|| {
        let mut next_due: Option<Instant> = None;

        loop {
            let config = AppConfig::load();
            let maybe_interval = config.auto_rescan_seconds().map(Duration::from_secs);

            let Some(interval) = maybe_interval else {
                next_due = None;
                std::thread::sleep(Duration::from_secs(2));
                continue;
            };

            let now = Instant::now();
            if next_due.is_none() {
                next_due = Some(now + interval);
            }

            let due_at = next_due.expect("next_due set above");
            if now < due_at {
                let wait = (due_at - now).min(Duration::from_secs(2));
                std::thread::sleep(wait);
                continue;
            }

            let meta = SongsStore::load_meta();
            if meta.processed_count < meta.count {
                // A scan is still running (or was just triggered). Delay a bit
                // so auto-rescan doesn't immediately cancel the in-flight scan
                // by bumping generation again.
                next_due = Some(now + Duration::from_secs(5));
                continue;
            }

            start_scan();
            next_due = Some(now + interval);
        }
    });
}

/// Watches Downtify's queue endpoint and triggers an immediate rescan when its
/// active download queue transitions from non-empty to empty.
pub(crate) fn ensure_downtify_queue_loop() {
    if DOWNTIFY_QUEUE_LOOP_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    std::thread::spawn(|| {
        let mut previously_active = false;

        loop {
            let config = AppConfig::load();
            let queue = match crate::downtify::load_queue(config.downtify_base_url.as_deref()) {
                Ok(queue) => queue,
                Err(_) => {
                    // Downtify may be offline; retry quietly.
                    std::thread::sleep(Duration::from_secs(2));
                    continue;
                }
            };

            let active_now = queue.iter().any(|entry| {
                entry
                    .as_object()
                    .and_then(|obj| obj.get("status"))
                    .and_then(|status| status.as_str())
                    .is_some_and(|status| status == "queued" || status == "downloading")
            });

            if previously_active && !active_now {
                info!("[scanner] Downtify queue drained; triggering immediate rescan");
                start_scan();
            }

            previously_active = active_now;
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}

/// Outcome of [`reconcile_cache`], scoped to this library: `matched` rows had
/// a transcript in the cache, of which `updated` were marked analyzed and
/// `skipped` were left alone because the entry is incomplete.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CacheReconcileSummary {
    pub matched: usize,
    pub updated: usize,
    pub skipped: usize,
}

const TRANSCRIPT_SUFFIX: &str = "_transcript.json";

/// Mark library rows analyzed when a complete analysis for their hash exists
/// in the cache — the case where another machine sharing the cache folder did
/// the work. Only rows already in the library are touched; nothing is created,
/// moved, or re-analyzed. Entries without stems or with a transcript that is
/// not valid JSON yet are skipped so a half-written analysis never becomes a
/// playable song.
pub fn reconcile_cache() -> Result<CacheReconcileSummary, String> {
    let cache = CacheDir::new();
    let cached_hashes = list_transcript_hashes(&cache)?;
    let candidates: HashSet<String> = library_db::iter_file_hashes_reconcilable()
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();

    let mut summary = CacheReconcileSummary {
        matched: 0,
        updated: 0,
        skipped: 0,
    };
    for hash in cached_hashes
        .iter()
        .filter(|hash| candidates.contains(*hash))
    {
        summary.matched += 1;
        let meta = match try_read_transcript_meta(&cache, hash) {
            Some(meta) if cache.transcript_exists(hash) => meta,
            _ => {
                warn!(
                    "[scanner] Cached analysis for {hash} is incomplete; leaving song unanalyzed"
                );
                summary.skipped += 1;
                continue;
            }
        };
        let _ = library_db::analysis_queue_delete(hash);
        if analyzer::update_song_analyzed(
            hash,
            true,
            meta.language,
            Some(meta.source),
            meta.key,
            Some(meta.tempo),
        ) {
            summary.updated += 1;
        }
    }

    info!(
        "[scanner] Cache reconcile: {} library song(s) have a cached transcript, {} marked analyzed, {} incomplete",
        summary.matched, summary.updated, summary.skipped
    );
    Ok(summary)
}

/// Song hashes that have a base transcript in the cache, read from file names
/// so a shared network cache is listed once instead of stat-ed per song.
fn list_transcript_hashes(cache: &CacheDir) -> Result<HashSet<String>, String> {
    let entries =
        std::fs::read_dir(&cache.path).map_err(|e| format!("Cannot read cache folder: {e}"))?;
    let mut hashes = HashSet::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if let Some(hash) = name.strip_suffix(TRANSCRIPT_SUFFIX)
            && is_song_hash(hash)
        {
            hashes.insert(hash.to_string());
        }
    }
    Ok(hashes)
}

/// Song hashes are the first 32 hex chars of a blake3 digest; variant
/// transcripts (`<hash>_transcript_<tempo>.json`) never match this shape.
fn is_song_hash(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}
