pub mod auth;
pub mod cache;
pub mod drive_sync;
pub mod library;
pub mod lyrics;
pub mod models;
pub mod youtube;

use cache::{
    auto_cache_song, backfill_missing_thumbs, clear_all_cache_files, delete_cache_item,
    download_song_async, get_cache_dir, get_cached_file, get_cached_songs, get_cache_stats,
};
use library::{
    create_playlist as lib_create_playlist, delete_playlist as lib_delete_playlist, get_favorites,
    get_playlists as lib_get_playlists, is_favorite,
    remove_from_playlist as lib_remove_from_playlist, rename_playlist as lib_rename_playlist,
    toggle_favorite, toggle_in_playlist as lib_toggle_in_playlist,
};
use lyrics::fetch_lyrics;
use models::{
    CacheItem, CacheStats, GoogleAuthProof, GoogleAuthStatus, LyricsResult, MobileOAuthPrep,
    Playlist, SearchPage, Song, StreamResult, SyncMergeOutcome,
};
use tauri::Emitter;
use youtube::{
    get_more_similar_songs as fetch_more_similar_songs,
    get_new_releases as fetch_new_releases,
    get_similar_songs as fetch_similar_songs,
    get_suggestions, get_trending_feed as fetch_trending_feed, invalidate_stream_cache, resolve_stream_url_force,
    search_continuation, search_songs,
};
use tauri::Manager;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[tauri::command]
async fn search_music(query: String) -> Result<SearchPage, String> {
    search_songs(&query).await
}

#[tauri::command]
async fn search_more(continuation_token: String) -> Result<SearchPage, String> {
    search_continuation(&continuation_token).await
}

#[tauri::command]
async fn get_similar_songs(video_id: String) -> Result<SearchPage, String> {
    fetch_similar_songs(&video_id).await
}

#[tauri::command]
async fn get_more_similar_songs(continuation_token: String) -> Result<SearchPage, String> {
    fetch_more_similar_songs(&continuation_token).await
}

#[tauri::command]
async fn get_trending_feed(country_code: Option<String>, mood: Option<String>) -> Result<SearchPage, String> {
    fetch_trending_feed(country_code.as_deref(), mood.as_deref()).await
}

#[tauri::command]
async fn get_new_releases(country_code: Option<String>) -> Result<Vec<Song>, String> {
    fetch_new_releases(country_code.as_deref()).await
}

#[tauri::command]
async fn get_search_suggestions(query: String) -> Result<Vec<String>, String> {
    get_suggestions(&query).await
}

#[tauri::command]
async fn get_stream(song: Song, auto_save: Option<bool>, force_refresh: Option<bool>) -> Result<StreamResult, String> {
    // 1. Check if already cached locally (unless force_refresh is requested)
    let force = force_refresh.unwrap_or(false);
    if !force {
        if let Some(cached_path) = get_cached_file(&song.id) {
            let path_str = cached_path.to_string_lossy().to_string();
            return Ok(StreamResult {
                url: path_str.clone(),
                is_cached: true,
                local_path: Some(path_str),
            });
        }
    }

    // 2. Resolve stream URL from YouTube for instant playback (checks in-memory cache first)
    let stream_url = resolve_stream_url_force(&song.id, force).await?;

    // 3. Trigger automatic background cache if explicitly requested
    if auto_save.unwrap_or(false) {
        let song_clone = song.clone();
        tokio::spawn(async move {
            let _ = auto_cache_song(song_clone).await;
        });
    }

    Ok(StreamResult {
        url: stream_url,
        is_cached: false,
        local_path: None,
    })
}

#[tauri::command]
async fn get_online_stream(song: Song, force_refresh: Option<bool>) -> Result<StreamResult, String> {
    let force = force_refresh.unwrap_or(true);
    let stream_url = resolve_stream_url_force(&song.id, force).await?;
    Ok(StreamResult {
        url: stream_url,
        is_cached: false,
        local_path: None,
    })
}

#[tauri::command]
async fn invalidate_stream(video_id: String) -> Result<(), String> {
    invalidate_stream_cache(&video_id);
    Ok(())
}

#[tauri::command]
async fn get_cached_audio_bytes(video_id: String) -> Result<Vec<u8>, String> {
    if let Some(path) = get_cached_file(&video_id) {
        std::fs::read(&path).map_err(|e| format!("Failed to read cached audio: {}", e))
    } else {
        Err("File not cached".to_string())
    }
}

#[tauri::command]
async fn prefetch_stream(song: Song) -> Result<StreamResult, String> {
    get_stream(song, Some(false), Some(false)).await
}

#[tauri::command]
async fn trigger_auto_cache(app: tauri::AppHandle, song: Song) -> Result<(), String> {
    let song_clone = song.clone();
    tokio::spawn(async move {
        if let Ok(_) = auto_cache_song(song_clone.clone()).await {
            use tauri::Emitter;
            let _ = app.emit("cache-updated", song_clone.id);
        }
    });
    Ok(())
}

#[tauri::command]
async fn download_song(app: tauri::AppHandle, song: Song) -> Result<bool, String> {
    download_song_async(song.clone()).await?;
    use tauri::Emitter;
    let _ = app.emit("cache-updated", song.id);
    Ok(true)
}

#[tauri::command]
fn get_all_cached() -> Result<Vec<CacheItem>, String> {
    get_cached_songs()
}

#[tauri::command]
async fn backfill_cached_thumbs(app: tauri::AppHandle) -> Result<bool, String> {
    let updated = backfill_missing_thumbs().await;
    if updated {
        use tauri::Emitter;
        let _ = app.emit("cache-updated", "thumbs");
    }
    Ok(updated)
}

#[tauri::command]
fn delete_cache(app: tauri::AppHandle, id: String) -> Result<(), String> {
    delete_cache_item(&id)?;
    use tauri::Emitter;
    let _ = app.emit("cache-updated", id);
    Ok(())
}

#[tauri::command]
fn clear_cache(app: tauri::AppHandle) -> Result<(), String> {
    clear_all_cache_files()?;
    use tauri::Emitter;
    let _ = app.emit("cache-updated", "");
    Ok(())
}

#[tauri::command]
fn open_cache_dir() -> Result<(), String> {
    let dir = get_cache_dir();
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let mut cmd = Command::new("explorer");
        cmd.arg(&dir);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn().map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let _ = Command::new("open").arg(&dir).spawn().map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let _ = Command::new("xdg-open").arg(&dir).spawn().map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn get_stats() -> Result<CacheStats, String> {
    get_cache_stats()
}

#[tauri::command]
fn get_liked_songs() -> Result<Vec<Song>, String> {
    get_favorites()
}

#[tauri::command]
fn toggle_like(song: Song) -> Result<bool, String> {
    toggle_favorite(song)
}

#[tauri::command]
fn check_is_liked(id: String) -> Result<bool, String> {
    Ok(is_favorite(&id))
}

#[tauri::command]
fn get_playlists() -> Result<Vec<Playlist>, String> {
    lib_get_playlists()
}

#[tauri::command]
fn create_playlist(name: String) -> Result<Playlist, String> {
    lib_create_playlist(name)
}

#[tauri::command]
fn delete_playlist(id: String) -> Result<(), String> {
    lib_delete_playlist(&id)
}

#[tauri::command]
fn rename_playlist(id: String, name: String) -> Result<(), String> {
    lib_rename_playlist(&id, name)
}

#[tauri::command]
fn toggle_in_playlist(playlist_id: String, song: Song) -> Result<bool, String> {
    lib_toggle_in_playlist(&playlist_id, song)
}

#[tauri::command]
fn remove_from_playlist(playlist_id: String, song_id: String) -> Result<(), String> {
    lib_remove_from_playlist(&playlist_id, &song_id)
}

#[tauri::command]
async fn import_external_playlist(url: String) -> Result<Playlist, String> {
    youtube::import_external_playlist(url).await
}

#[tauri::command]
async fn get_song_lyrics(title: String, artist: String, duration_secs: Option<u64>) -> Result<LyricsResult, String> {
    fetch_lyrics(&title, &artist, duration_secs).await
}

#[tauri::command]
fn minimize_window(#[allow(unused_variables)] window: tauri::Window) {
    #[cfg(desktop)]
    let _ = window.minimize();
}

#[tauri::command]
fn toggle_maximize_window(#[allow(unused_variables)] window: tauri::Window) -> bool {
    #[cfg(desktop)]
    {
        if let Ok(is_max) = window.is_maximized() {
            if is_max {
                let _ = window.unmaximize();
                return false;
            } else {
                let _ = window.maximize();
                return true;
            }
        }
    }
    false
}

#[tauri::command]
fn is_window_maximized(#[allow(unused_variables)] window: tauri::Window) -> bool {
    #[cfg(desktop)]
    {
        return window.is_maximized().unwrap_or(false);
    }
    #[cfg(not(desktop))]
    false
}

#[tauri::command]
fn close_window(window: tauri::Window) {
    let _ = window.close();
}

#[tauri::command]
fn start_drag(#[allow(unused_variables)] window: tauri::Window) {
    #[cfg(desktop)]
    let _ = window.start_dragging();
}

#[tauri::command]
fn get_google_auth_status() -> GoogleAuthStatus {
    auth::get_auth_status()
}

#[tauri::command]
async fn google_sign_in_desktop(app: tauri::AppHandle) -> Result<GoogleAuthStatus, String> {
    auth::sign_in_desktop(app).await
}

#[tauri::command]
fn google_prepare_mobile_oauth(platform: String) -> Result<MobileOAuthPrep, String> {
    auth::prepare_mobile_oauth(&platform)
}

#[tauri::command]
async fn google_complete_mobile_oauth(
    app: tauri::AppHandle,
    callback_url: String,
) -> Result<GoogleAuthStatus, String> {
    auth::complete_mobile_oauth(app, callback_url).await
}

#[tauri::command]
async fn google_save_android_native_auth(
    app: tauri::AppHandle,
    id_token: String,
    access_token: String,
    expires_in_secs: Option<u64>,
    email: String,
    name: String,
    picture: String,
) -> Result<GoogleAuthStatus, String> {
    auth::save_android_native_auth(
        app,
        id_token,
        access_token,
        expires_in_secs,
        email,
        name,
        picture,
    )
    .await
}

#[tauri::command]
fn google_update_access_token(
    app: tauri::AppHandle,
    access_token: String,
    expires_in_secs: Option<u64>,
) -> Result<GoogleAuthStatus, String> {
    auth::update_access_token(&app, access_token, expires_in_secs)
}

#[tauri::command]
fn google_sign_out(app: tauri::AppHandle) -> Result<(), String> {
    auth::clear_stored_session()?;
    let status = auth::get_auth_status();
    let _ = app.emit("google-auth-updated", &status);
    Ok(())
}

#[tauri::command]
async fn google_sync_now(
    app: tauri::AppHandle,
    taste_profile: serde_json::Value,
) -> Result<SyncMergeOutcome, String> {
    drive_sync::sync_with_drive(&app, taste_profile).await
}

#[tauri::command]
fn get_social_api_url() -> String {
    auth::get_social_api_url()
}

#[tauri::command]
async fn get_google_auth_proof() -> Result<GoogleAuthProof, String> {
    auth::get_google_auth_proof().await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_auth_session::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                cache::init_app_dir(dir);
            }

            // Pre-warm YouTube visitor session & connection pool asynchronously on boot
            tauri::async_runtime::spawn(async {
                youtube::prewarm_session().await;
            });

            #[cfg(desktop)]
            if let Some(icon) = app.default_window_icon() {
                for (_label, window) in app.webview_windows() {
                    let _ = window.set_icon(icon.clone());
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            search_music,
            search_more,
            get_similar_songs,
            get_more_similar_songs,
            get_trending_feed,
            get_new_releases,
            get_search_suggestions,
            get_stream,
            get_online_stream,
            invalidate_stream,
            get_cached_audio_bytes,
            prefetch_stream,
            trigger_auto_cache,
            download_song,
            get_all_cached,
            backfill_cached_thumbs,
            delete_cache,
            clear_cache,
            open_cache_dir,
            get_stats,
            get_liked_songs,
            toggle_like,
            check_is_liked,
            get_playlists,
            create_playlist,
            delete_playlist,
            rename_playlist,
            toggle_in_playlist,
            remove_from_playlist,
            import_external_playlist,
            get_song_lyrics,
            minimize_window,
            toggle_maximize_window,
            is_window_maximized,
            close_window,
            start_drag,
            get_google_auth_status,
            google_sign_in_desktop,
            google_prepare_mobile_oauth,
            google_complete_mobile_oauth,
            google_save_android_native_auth,
            google_update_access_token,
            google_sign_out,
            google_sync_now,
            get_social_api_url,
            get_google_auth_proof,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
