use crate::models::{CacheItem, CacheStats, Song};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

static APP_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static CACHE_INDEX: std::sync::LazyLock<std::sync::RwLock<Option<Vec<CacheItem>>>> =
    std::sync::LazyLock::new(|| std::sync::RwLock::new(None));

pub fn invalidate_cache_index() {
    if let Ok(mut lock) = CACHE_INDEX.write() {
        *lock = None;
    }
}


pub fn init_app_dir(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = APP_DATA_DIR.set(dir);
}

pub fn get_app_dir() -> PathBuf {
    if let Some(dir) = APP_DATA_DIR.get() {
        return dir.clone();
    }

    #[cfg(target_os = "android")]
    {
        for candidate in ["/data/user/0/com.vibes.music/files", "/data/data/com.vibes.music/files"] {
            let p = PathBuf::from(candidate);
            if p.exists() || fs::create_dir_all(&p).is_ok() {
                return p;
            }
        }
    }

    let mut base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    base.push("Vibes");
    let _ = fs::create_dir_all(&base);
    base
}

const THUMB_EXTENSIONS: [&str; 4] = ["jpg", "jpeg", "webp", "png"];
const MIN_THUMB_BYTES: usize = 2_500;

pub fn get_cache_dir() -> PathBuf {
    let mut dir = get_app_dir();
    dir.push("cache");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn find_cached_thumb(video_id: &str) -> Option<PathBuf> {
    let cache_dir = get_cache_dir();
    for ext in THUMB_EXTENSIONS {
        let thumb_path = cache_dir.join(format!("{}.{}", video_id, ext));
        if thumb_path.exists() {
            if let Ok(meta) = fs::metadata(&thumb_path) {
                if meta.len() >= MIN_THUMB_BYTES as u64 {
                    return Some(thumb_path);
                }
            }
        }
    }
    None
}

fn remove_cached_thumb_files(video_id: &str) {
    let cache_dir = get_cache_dir();
    for ext in THUMB_EXTENSIONS {
        let _ = fs::remove_file(cache_dir.join(format!("{}.{}", video_id, ext)));
    }
    let _ = fs::remove_file(cache_dir.join(format!("{}.thumb.tmp", video_id)));
}

fn upgrade_googleusercontent_thumb(raw: &str) -> Option<String> {
    if !raw.contains("googleusercontent.com") {
        return None;
    }
    let slash_idx = raw.rfind('/')?;
    let eq_rel = raw[slash_idx..].find('=')?;
    let eq_idx = slash_idx + eq_rel;
    let suffix = &raw[eq_idx + 1..];
    if suffix.starts_with('w') || suffix.starts_with('s') {
        Some(format!("{}=w544-h544-l90-rj", &raw[..eq_idx]))
    } else {
        None
    }
}

fn build_thumb_candidates(raw_thumb: &str, video_id: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    let mut push_unique = |url: String| {
        if !url.is_empty() && !candidates.contains(&url) {
            candidates.push(url);
        }
    };

    let raw = raw_thumb.trim();
    if let Some(upgraded) = upgrade_googleusercontent_thumb(raw) {
        push_unique(upgraded);
        push_unique(raw.to_string());
        return candidates;
    }

    let vid = video_id.trim();
    if !vid.is_empty() {
        push_unique(format!("https://i.ytimg.com/vi/{}/maxresdefault.jpg", vid));
        push_unique(format!("https://i.ytimg.com/vi/{}/hq720.jpg", vid));
    }

    if let Some(clean_raw) = raw.split('?').next() {
        push_unique(clean_raw.to_string());
    }
    if !raw.is_empty() {
        push_unique(raw.to_string());
    }

    if !vid.is_empty() {
        push_unique(format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid));
        push_unique(format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", vid));
    }

    candidates
}

fn detect_image_ext(bytes: &[u8], content_type: Option<&str>) -> Option<&'static str> {
    if bytes.len() < MIN_THUMB_BYTES {
        return None;
    }
    let ct = content_type.unwrap_or("").to_ascii_lowercase();
    if ct.starts_with("text/") {
        return None;
    }

    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1A\n") {
        return Some("png");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }

    if ct.contains("webp") {
        Some("webp")
    } else if ct.contains("png") {
        Some("png")
    } else if ct.contains("jpeg") || ct.contains("jpg") || ct.starts_with("image/") {
        Some("jpg")
    } else {
        None
    }
}

pub async fn download_song_thumb(song: &Song) -> Option<PathBuf> {
    if let Some(existing) = find_cached_thumb(&song.id) {
        return Some(existing);
    }

    let cache_dir = get_cache_dir();
    let temp_path = cache_dir.join(format!("{}.thumb.tmp", song.id));
    let client = &crate::youtube::HTTP_CLIENT;
    let user_agent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

    for url in build_thumb_candidates(&song.thumb, &song.id) {
        let Ok(resp) = client
            .get(&url)
            .header("User-Agent", user_agent)
            .header("Accept", "image/webp,image/png,image/jpeg,image/*,*/*;q=0.8")
            .timeout(Duration::from_secs(6))
            .send()
            .await
        else {
            continue;
        };

        if !resp.status().is_success() {
            continue;
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .map(|s| s.to_string());

        let Ok(bytes) = resp.bytes().await else {
            continue;
        };

        let Some(ext) = detect_image_ext(&bytes, content_type.as_deref()) else {
            continue;
        };

        if fs::write(&temp_path, &bytes).is_err() {
            let _ = fs::remove_file(&temp_path);
            continue;
        }

        let final_path = cache_dir.join(format!("{}.{}", song.id, ext));
        remove_cached_thumb_files_except(&cache_dir, &song.id, Some(&temp_path));
        if fs::rename(&temp_path, &final_path).is_ok() {
            return Some(final_path);
        }
        let _ = fs::remove_file(&temp_path);
    }

    None
}

fn remove_cached_thumb_files_except(cache_dir: &std::path::Path, video_id: &str, keep: Option<&std::path::Path>) {
    for ext in THUMB_EXTENSIONS {
        let p = cache_dir.join(format!("{}.{}", video_id, ext));
        if keep != Some(p.as_path()) {
            let _ = fs::remove_file(p);
        }
    }
    let tmp = cache_dir.join(format!("{}.thumb.tmp", video_id));
    if keep != Some(tmp.as_path()) {
        let _ = fs::remove_file(tmp);
    }
}

pub fn get_cached_file(video_id: &str) -> Option<PathBuf> {
    let cache_dir = get_cache_dir();
    let audio_path = cache_dir.join(format!("{}.m4a", video_id));
    if audio_path.exists() {
        if let Ok(metadata) = fs::metadata(&audio_path) {
            // Valid complete audio tracks are >= 50KB
            if metadata.len() >= 50_000 {
                return Some(audio_path);
            }
        }
    }
    None
}

pub fn save_song_metadata(song: &Song) -> Result<(), String> {
    let cache_dir = get_cache_dir();
    let meta_path = cache_dir.join(format!("{}.json", song.id));
    let json_str = serde_json::to_string_pretty(song)
        .map_err(|e| format!("Failed to serialize metadata: {}", e))?;
    fs::write(meta_path, json_str).map_err(|e| format!("Failed to save metadata: {}", e))?;
    Ok(())
}

async fn download_audio_to_disk(video_id: &str, audio_path: &std::path::Path, temp_path: &std::path::Path) -> Result<u64, String> {
    // Clean up any stale temp file from an interrupted prior download
    let _ = fs::remove_file(temp_path);

    // Resolve direct audio stream URL
    let mut stream_url = crate::youtube::resolve_stream_url(video_id).await?;

    let client = &crate::youtube::HTTP_CLIENT;
    let user_agent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

    // Probe with Range 0-0 to obtain total file size & verify stream validity
    let mut probe_resp = client
        .get(&stream_url)
        .header("Range", "bytes=0-0")
        .header("Origin", "https://www.youtube.com")
        .header("Referer", "https://www.youtube.com/")
        .header("User-Agent", user_agent)
        .send()
        .await;

    // If stream URL is expired or forbidden (403), re-resolve a fresh URL directly
    if let Ok(ref r) = probe_resp {
        if r.status() == reqwest::StatusCode::FORBIDDEN || !r.status().is_success() {
            if let Ok(fresh_url) = crate::youtube::resolve_stream_url_innertube(video_id).await {
                stream_url = fresh_url;
                probe_resp = client
                    .get(&stream_url)
                    .header("Range", "bytes=0-0")
                    .header("Origin", "https://www.youtube.com")
                    .header("Referer", "https://www.youtube.com/")
                    .header("User-Agent", user_agent)
                    .send()
                    .await;
            }
        }
    }

    let probe_resp = probe_resp.map_err(|e| format!("Download network probe error: {}", e))?;
    if !probe_resp.status().is_success() && probe_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(format!("Download probe HTTP error: {}", probe_resp.status()));
    }

    // Extract total size from Content-Range header e.g. "bytes 0-0/4557665"
    let total_size: usize = probe_resp
        .headers()
        .get("content-range")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.split('/').last())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(temp_path)
        .map_err(|e| format!("Failed to create temporary cache file: {}", e))?;
    let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);

    if total_size >= 50_000 {
        // Chunked range download (256 KB chunks finish well inside HTTP timeouts even on throttled mobile CDNs)
        let chunk_size: usize = 256 * 1024;
        let mut offset: usize = 0;

        while offset < total_size {
            let end = (offset + chunk_size - 1).min(total_size - 1);
            let range_hdr = format!("bytes={}-{}", offset, end);

            let mut chunk_bytes: Option<Vec<u8>> = None;
            for retry in 0..3 {
                let c_resp = client
                    .get(&stream_url)
                    .header("Range", &range_hdr)
                    .header("Origin", "https://www.youtube.com")
                    .header("Referer", "https://www.youtube.com/")
                    .header("User-Agent", user_agent)
                    .timeout(Duration::from_secs(20))
                    .send()
                    .await;

                match c_resp {
                    Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::PARTIAL_CONTENT => {
                        if let Ok(b) = r.bytes().await {
                            if !b.is_empty() {
                                chunk_bytes = Some(b.to_vec());
                                break;
                            }
                        }
                    }
                    _ => {
                        if retry < 2 {
                            tokio::time::sleep(Duration::from_millis(200 * (retry + 1))).await;
                        }
                    }
                }
            }

            let b = chunk_bytes.ok_or_else(|| {
                let _ = fs::remove_file(temp_path);
                format!("Failed downloading audio chunk {} after retries", range_hdr)
            })?;

            offset += b.len();
            writer.write_all(&b).map_err(|e| {
                let _ = fs::remove_file(temp_path);
                format!("Failed writing chunk to disk: {}", e)
            })?;
        }
    } else {
        // Fallback for non-ranged streams: stream directly into file
        let full_resp = client
            .get(&stream_url)
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/")
            .header("User-Agent", user_agent)
            .send()
            .await
            .map_err(|e| format!("Download stream error: {}", e))?;

        if !full_resp.status().is_success() {
            let _ = fs::remove_file(temp_path);
            return Err(format!("Download stream HTTP error: {}", full_resp.status()));
        }

        let full_bytes = full_resp.bytes().await.map_err(|e| {
            let _ = fs::remove_file(temp_path);
            format!("Failed reading audio bytes: {}", e)
        })?;

        writer.write_all(&full_bytes).map_err(|e| {
            let _ = fs::remove_file(temp_path);
            format!("Failed writing cache file: {}", e)
        })?;
    }

    writer.flush().map_err(|e| {
        let _ = fs::remove_file(temp_path);
        format!("Failed flushing cache file: {}", e)
    })?;
    drop(writer);

    // Verify written file size
    let final_len = fs::metadata(temp_path).map(|m| m.len()).unwrap_or(0);
    if final_len < 50_000 {
        let _ = fs::remove_file(temp_path);
        return Err("Downloaded audio file too small".to_string());
    }

    // Atomically finalize: remove existing audio_path first to guarantee rename succeeds on Windows & Android
    let _ = fs::remove_file(audio_path);
    fs::rename(temp_path, audio_path).map_err(|e| {
        let _ = fs::remove_file(temp_path);
        format!("Failed finalizing cache file: {}", e)
    })?;

    Ok(final_len)
}

pub async fn download_song_async(song: Song) -> Result<(), String> {
    let video_id = song.id.clone();
    let cache_dir = get_cache_dir();
    let audio_path = cache_dir.join(format!("{}.m4a", video_id));
    let temp_path = cache_dir.join(format!("{}.m4a.tmp", video_id));

    // 1. If already completely downloaded, ensure metadata and thumbnail exist and return
    if audio_path.exists() {
        if let Ok(meta) = fs::metadata(&audio_path) {
            if meta.len() >= 50_000 {
                let thumb_saved = if find_cached_thumb(&video_id).is_none() {
                    download_song_thumb(&song).await.is_some()
                } else {
                    false
                };
                let _ = save_song_metadata(&song);
                if thumb_saved {
                    invalidate_cache_index();
                }
                return Ok(());
            }
        }
    }

    // 2. Download audio and thumbnail concurrently so artwork adds zero extra wait time
    let (audio_res, _thumb_res) = tokio::join!(
        download_audio_to_disk(&video_id, &audio_path, &temp_path),
        download_song_thumb(&song)
    );

    let final_len = match audio_res {
        Ok(len) => len,
        Err(e) => {
            if !audio_path.exists() {
                remove_cached_thumb_files(&video_id);
            }
            return Err(e);
        }
    };

    save_song_metadata(&song)?;
    invalidate_cache_index();
    println!("[Cache Saved] Downloaded: {} ({}) [{} KB]", song.title, video_id, final_len / 1024);
    Ok(())
}

pub async fn auto_cache_song(song: Song) -> Result<(), String> {
    download_song_async(song).await
}

pub fn get_cached_songs() -> Result<Vec<CacheItem>, String> {
    if let Ok(lock) = CACHE_INDEX.read() {
        if let Some(ref items) = *lock {
            return Ok(items.clone());
        }
    }
    let items = scan_cached_songs_from_disk()?;
    if let Ok(mut lock) = CACHE_INDEX.write() {
        *lock = Some(items.clone());
    }
    Ok(items)
}

fn scan_cached_songs_from_disk() -> Result<Vec<CacheItem>, String> {
    let cache_dir = get_cache_dir();
    let mut items = Vec::new();

    let entries = fs::read_dir(&cache_dir).map_err(|e| format!("Failed to read cache dir: {}", e))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            let file_stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let audio_path = cache_dir.join(format!("{}.m4a", file_stem));

            if audio_path.exists() {
                if let Ok(meta) = fs::metadata(&audio_path) {
                    if meta.len() >= 50_000 {
                        if let Ok(content) = fs::read_to_string(&path) {
                            if let Ok(song) = serde_json::from_str::<Song>(&content) {
                                let cached_time = meta
                                    .modified()
                                    .map(|t| format!("{:?}", t))
                                    .unwrap_or_else(|_| "Recently".to_string());
                                let thumb_path = find_cached_thumb(&song.id);
                                let thumb_size = thumb_path
                                    .as_ref()
                                    .and_then(|p| fs::metadata(p).ok())
                                    .map(|m| m.len())
                                    .unwrap_or(0);

                                items.push(CacheItem {
                                    id: song.id,
                                    title: song.title,
                                    artist: song.artist,
                                    album: song.album,
                                    duration: song.duration,
                                    thumb: song.thumb,
                                    local_thumb: thumb_path.map(|p| p.to_string_lossy().to_string()),
                                    file_size_bytes: meta.len() + thumb_size,
                                    cached_at: cached_time,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(items)
}

pub async fn backfill_missing_thumbs() -> bool {
    let Ok(items) = get_cached_songs() else {
        return false;
    };
    let mut updated_any = false;
    for item in items {
        if item.local_thumb.is_some() {
            continue;
        }
        let song = Song {
            id: item.id,
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            thumb: item.thumb,
            ..Default::default()
        };
        if download_song_thumb(&song).await.is_some() {
            updated_any = true;
        }
    }
    if updated_any {
        invalidate_cache_index();
    }
    updated_any
}

pub fn delete_cache_item(video_id: &str) -> Result<(), String> {
    let cache_dir = get_cache_dir();
    let audio_path = cache_dir.join(format!("{}.m4a", video_id));
    let temp_path = cache_dir.join(format!("{}.m4a.tmp", video_id));
    let meta_path = cache_dir.join(format!("{}.json", video_id));

    let _ = fs::remove_file(audio_path);
    let _ = fs::remove_file(temp_path);
    let _ = fs::remove_file(meta_path);
    remove_cached_thumb_files(video_id);
    invalidate_cache_index();
    Ok(())
}

pub fn clear_all_cache_files() -> Result<(), String> {
    let cache_dir = get_cache_dir();
    if let Ok(entries) = fs::read_dir(&cache_dir) {
        for entry in entries.flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
    invalidate_cache_index();
    Ok(())
}

pub fn get_cache_stats() -> Result<CacheStats, String> {
    let items = get_cached_songs()?;
    let total_songs = items.len();
    let total_bytes: u64 = items.iter().map(|i| i.file_size_bytes).sum();
    let total_size_mb = (total_bytes as f64) / (1024.0 * 1024.0);

    Ok(CacheStats {
        total_songs,
        total_size_mb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_thumb_helpers() {
        let upgraded = upgrade_googleusercontent_thumb(
            "https://lh3.googleusercontent.com/abc123=w60-h60-l90-rj",
        );
        assert_eq!(
            upgraded.as_deref(),
            Some("https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj")
        );

        let candidates = build_thumb_candidates(
            "https://i.ytimg.com/vi/kJQP7kiw5Fk/hq720.jpg?sqp=123",
            "kJQP7kiw5Fk",
        );
        assert_eq!(
            candidates.first().map(String::as_str),
            Some("https://i.ytimg.com/vi/kJQP7kiw5Fk/maxresdefault.jpg")
        );
        assert!(candidates.contains(&"https://i.ytimg.com/vi/kJQP7kiw5Fk/hq720.jpg".to_string()));

        let mut fake_jpg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        fake_jpg.resize(MIN_THUMB_BYTES, 0);
        assert_eq!(detect_image_ext(&fake_jpg, Some("text/plain")), None);
        assert_eq!(detect_image_ext(&fake_jpg, Some("image/jpeg")), Some("jpg"));
        assert_eq!(detect_image_ext(&[0xFF, 0xD8, 0xFF], Some("image/jpeg")), None);
    }

    #[tokio::test]
    async fn test_full_download_pipeline() {
        let song = Song {
            id: "kJQP7kiw5Fk".to_string(),
            title: "Despacito".to_string(),
            artist: "Luis Fonsi".to_string(),
            album: "Vida".to_string(),
            duration: "3:48".to_string(),
            thumb: "".to_string(),
            ..Default::default()
        };

        // Test download
        let res = download_song_async(song.clone()).await;
        assert!(res.is_ok(), "Download failed: {:?}", res.err());

        // Verify cached audio and thumbnail files exist
        let cached = get_cached_file(&song.id);
        assert!(cached.is_some(), "Cached audio file not found");
        let cached_thumb = find_cached_thumb(&song.id);
        assert!(cached_thumb.is_some(), "Cached thumbnail file not found");

        // Verify it appears in get_cached_songs() with local_thumb
        let songs = get_cached_songs().unwrap();
        let entry = songs.iter().find(|s| s.id == song.id).expect("Song not in cached list");
        assert!(entry.local_thumb.is_some(), "local_thumb missing in CacheItem");

        // Clean up test cache and verify both audio and thumbnail are removed
        let _ = delete_cache_item(&song.id);
        assert!(find_cached_thumb(&song.id).is_none(), "Cached thumbnail was not deleted");
    }
}


