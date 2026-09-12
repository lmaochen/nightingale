use app_core::{
    ensure_mp3_stems_ready_payload, AudioPaths, PixabayVideoDownloaded, PlaybackWarmupStatus,
};
use tauri::{AppHandle, Emitter};

#[tauri::command]
pub(crate) fn load_transcript(file_hash: String) -> Result<serde_json::Value, String> {
    app_core::load_transcript(&file_hash).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn get_audio_paths(file_hash: String) -> AudioPaths {
    app_core::get_audio_paths(&file_hash)
}

#[tauri::command]
pub(crate) fn get_audio_paths_client_mp3(file_hash: String) -> AudioPaths {
    app_core::get_audio_paths_client_mp3(&file_hash)
}

#[tauri::command]
pub(crate) fn ensure_mp3_stems(app: AppHandle, file_hash: String) {
    std::thread::spawn(move || {
        let _ = app.emit("stems-ready", ensure_mp3_stems_ready_payload(file_hash));
    });
}

#[tauri::command]
pub(crate) fn warm_stems_cache() -> bool {
    app_core::warm_stems_cache_background()
}

#[tauri::command]
pub(crate) fn warm_server_pcm_cache() -> bool {
    app_core::warm_server_pcm_cache_background()
}

#[tauri::command]
pub(crate) fn get_playback_warmup_status() -> PlaybackWarmupStatus {
    app_core::playback_warmup_status()
}

#[tauri::command]
pub(crate) fn ensure_playable_source_video(file_hash: String) -> Option<String> {
    app_core::ensure_playable_source_video(&file_hash)
        .ok()
        .flatten()
}

#[tauri::command]
pub(crate) fn fetch_pixabay_videos(app: AppHandle, flavor: String) -> Vec<String> {
    let cached = app_core::get_cached_pixabay_videos(&flavor);

    let flavor_clone = flavor.clone();
    std::thread::spawn(move || {
        app_core::download_pixabay_videos(&flavor_clone, move |path, evicted_path| {
            let _ = app.emit(
                "pixabay-video-downloaded",
                PixabayVideoDownloaded::new(flavor.clone(), path, evicted_path),
            );
        });
    });

    cached
}
