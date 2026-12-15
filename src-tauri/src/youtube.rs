use crate::models::{
    AlbumDetail, AlbumPreview, ArtistDetail, ArtistPreview, CuratedPlaylistsPage,
    CuratedPlaylistsShelf, MoodCategory, Playlist, PlaylistDetail, PlaylistPreview,
    RichSearchResult, SearchPage, Song, SongVideoHighlight, TopSearchResult,
};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, USER_AGENT};
use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
use std::process::Command;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static STREAM_CACHE: LazyLock<RwLock<HashMap<String, (String, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static VIDEO_HIGHLIGHT_CACHE: LazyLock<RwLock<HashMap<String, (Option<SongVideoHighlight>, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static PREFERRED_AUDIO_QUALITY: LazyLock<RwLock<String>> =
    LazyLock::new(|| RwLock::new("auto".to_string()));

static PREFERRED_VIDEO_QUALITY: LazyLock<RwLock<String>> =
    LazyLock::new(|| RwLock::new("auto".to_string()));

fn normalize_audio_quality(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "low" | "64" | "64k" => "low",
        "standard" | "medium" | "128" | "128k" => "standard",
        "high" | "best" | "256" | "256k" => "high",
        _ => "auto",
    }
}

fn normalize_video_quality(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" | "none" | "disabled" => "off",
        "360" | "360p" | "low" => "360p",
        "480" | "480p" | "medium" | "balanced" => "480p",
        "720" | "720p" | "hd" | "high" => "720p",
        "1080" | "1080p" | "fhd" | "ultra" => "1080p",
        _ => "auto",
    }
}

pub fn get_audio_quality() -> String {
    PREFERRED_AUDIO_QUALITY
        .read()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "auto".to_string())
}

pub fn get_video_quality() -> String {
    PREFERRED_VIDEO_QUALITY
        .read()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "auto".to_string())
}

pub fn set_media_quality(audio_quality: &str, video_quality: &str) -> (String, String) {
    let next_audio = normalize_audio_quality(audio_quality).to_string();
    let next_video = normalize_video_quality(video_quality).to_string();
    let mut audio_changed = false;
    let mut video_changed = false;
    if let Ok(mut g) = PREFERRED_AUDIO_QUALITY.write() {
        if *g != next_audio {
            *g = next_audio.clone();
            audio_changed = true;
        }
    }
    if let Ok(mut g) = PREFERRED_VIDEO_QUALITY.write() {
        if *g != next_video {
            *g = next_video.clone();
            video_changed = true;
        }
    }
    if audio_changed {
        if let Ok(mut cache) = STREAM_CACHE.write() {
            cache.clear();
        }
    }
    if video_changed {
        if let Ok(mut cache) = VIDEO_HIGHLIGHT_CACHE.write() {
            cache.clear();
        }
    }
    (next_audio, next_video)
}

static SEARCH_CACHE: LazyLock<RwLock<HashMap<String, (SearchPage, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static SEARCH_RICH_CACHE: LazyLock<RwLock<HashMap<String, (RichSearchResult, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static ARTIST_CACHE: LazyLock<RwLock<HashMap<String, (ArtistDetail, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static ALBUM_CACHE: LazyLock<RwLock<HashMap<String, (AlbumDetail, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static PLAYLIST_BROWSE_CACHE: LazyLock<RwLock<HashMap<String, (PlaylistDetail, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

static CURATED_PLAYLISTS_CACHE: LazyLock<RwLock<HashMap<String, (CuratedPlaylistsPage, Instant)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

struct VisitorSession {
    visitor_id: String,
    cookies: String,
    timestamp: Instant,
}

static VISITOR_SESSION: LazyLock<RwLock<Option<VisitorSession>>> =
    LazyLock::new(|| RwLock::new(None));

pub static HTTP_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .gzip(true)
        .brotli(true)
        .deflate(true)
        .tcp_keepalive(Duration::from_secs(60))
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(10)
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn is_valid_duration(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() || s.len() > 9 {
        return false;
    }
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return false;
    }
    parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

fn extract_artist_from_value(v: &Value) -> String {
    let candidate_paths = [
        "/ownerText/runs",
        "/longBylineText/runs",
        "/shortBylineText/runs",
        "/bylineText/runs",
    ];

    for path in candidate_paths {
        if let Some(runs) = v.pointer(path).and_then(|r| r.as_array()) {
            for r in runs {
                if let Some(t) = r.get("text").and_then(|t| t.as_str()) {
                    let trimmed = t.trim();
                    let lower = trimmed.to_lowercase();
                    if trimmed.is_empty()
                        || trimmed == "•"
                        || trimmed == "·"
                        || trimmed == "|"
                        || trimmed == ","
                        || trimmed == "&"
                        || lower == "song"
                        || lower == "video"
                        || lower == "episode"
                        || lower == "podcast"
                        || lower == "artist"
                        || lower == "album"
                        || lower.ends_with("views")
                        || lower.ends_with("plays")
                        || is_valid_duration(trimmed)
                    {
                        continue;
                    }
                    return trimmed.to_string();
                }
            }
        }
    }

    let simple_paths = [
        "/ownerText/simpleText",
        "/longBylineText/simpleText",
        "/shortBylineText/simpleText",
        "/metadata/lockupMetadataViewModel/metadata/contentMetadataViewModel/metadataRows/0/metadataParts/0/text/content",
    ];
    for path in simple_paths {
        if let Some(t) = v.pointer(path).and_then(|t| t.as_str()) {
            let trimmed = t.trim();
            let lower = trimmed.to_lowercase();
            if !trimmed.is_empty() && lower != "song" && lower != "video" && lower != "episode" {
                return trimmed.to_string();
            }
        }
    }

    String::new()
}

fn clean_title_and_artist(raw_title: &str, raw_artist: &str) -> (String, String) {
    let mut title = raw_title.trim().to_string();
    let mut artist = raw_artist.trim().to_string();

    let invalid_artists = [
        "song", "video", "episode", "podcast", "artist", "album", "channel", "topic",
    ];
    if invalid_artists.contains(&artist.to_lowercase().as_str()) {
        artist = String::new();
    }

    let patterns = [
        "(Official Music Video)",
        "[Official Music Video]",
        "(Official Video)",
        "[Official Video]",
        "(Official Audio)",
        "[Official Audio]",
        "(Official Lyric Video)",
        "[Official Lyric Video]",
        "(Lyric Video)",
        "[Lyric Video]",
        "(Visualizer)",
        "[Visualizer]",
        "(Lyrics)",
        "[Lyrics]",
        "(Audio)",
        "[Audio]",
        "(Remastered)",
        "[Remastered]",
        "(HD)",
        "[HD]",
        "(4K)",
        "[4K]",
    ];

    for pat in patterns {
        if let Some(pos) = title.to_lowercase().rfind(&pat.to_lowercase()) {
            title.replace_range(pos..pos + pat.len(), "");
            title = title.trim().to_string();
        }
    }

    if let Some((p0, p1)) = title.split_once(" - ") {
        let p0_trimmed = p0.trim();
        let p1_trimmed = p1.trim();
        let lower_artist = artist.to_lowercase();
        let is_label = lower_artist.contains("records")
            || lower_artist.contains("music")
            || lower_artist.contains("t-series")
            || lower_artist.contains("vevo")
            || lower_artist.contains("official")
            || lower_artist.contains("label")
            || lower_artist.contains("company")
            || artist.is_empty();

        if (is_label
            || (!artist.is_empty()
                && (p0_trimmed.to_lowercase().contains(&lower_artist)
                    || lower_artist.contains(&p0_trimmed.to_lowercase()))))
            && !p0_trimmed.is_empty()
            && !p1_trimmed.is_empty()
        {
            artist = p0_trimmed.to_string();
            title = p1_trimmed.to_string();
        }
    }

    if artist.is_empty() {
        artist = "Unknown Artist".to_string();
    }
    if title.is_empty() {
        title = raw_title.trim().to_string();
    }

    (title, artist)
}

fn optimize_thumbnail_url(raw_url: &str) -> String {
    let raw = raw_url.trim();
    if raw.is_empty() {
        return String::new();
    }

    if raw.contains("googleusercontent.com") {
        if let Some(idx) = raw.find("=w") {
            return format!("{}=w544-h544-l90-rj", &raw[..idx]);
        } else if let Some(idx) = raw.find("=s") {
            return format!("{}=s544", &raw[..idx]);
        }
    }

    // Preserve signed YouTube image URLs (?sqp=...&rs=...) because stripping `rs=` causes 404s on playlist mosaics
    if raw.contains("rs=") || raw.contains("sqp=") {
        return raw.to_string();
    }

    // Strip benign tracking query parameters if present
    if let Some(idx) = raw.find('?') {
        return raw[..idx].to_string();
    }

    raw.to_string()
}

fn parse_video_item(v: &Value) -> Option<Song> {
    let video_id = v
        .get("videoId")
        .or_else(|| v.get("contentId"))
        .or_else(|| v.pointer("/itemPlayback/inlinePlayerData/onSelect/innertubeCommand/watchEndpoint/videoId"))
        .or_else(|| v.pointer("/rendererContext/commandContext/onTap/innertubeCommand/watchEndpoint/videoId"))
        .and_then(|id| id.as_str())?
        .to_string();

    if video_id.is_empty() {
        return None;
    }

    let raw_title = v
        .pointer("/title/runs/0/text")
        .or_else(|| v.pointer("/title/simpleText"))
        .or_else(|| v.pointer("/metadata/lockupMetadataViewModel/title/content"))
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();

    let raw_artist = extract_artist_from_value(v);
    let (title, artist) = clean_title_and_artist(&raw_title, &raw_artist);

    let duration = v
        .pointer("/lengthText/simpleText")
        .or_else(|| v.pointer("/lengthText/runs/0/text"))
        .and_then(|t| t.as_str())
        .unwrap_or("--:--")
        .trim()
        .to_string();

    let raw_thumb = v
        .pointer("/thumbnail/thumbnails")
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.last())
        .and_then(|th| th.get("url"))
        .or_else(|| {
            v.pointer("/contentImage/collectionThumbnailViewModel/primaryThumbnail/thumbnailViewModel/image/sources/0/url")
        })
        .or_else(|| {
            v.pointer("/contentImage/thumbnailViewModel/image/sources/0/url")
        })
        .and_then(|u| u.as_str())
        .unwrap_or("");
    let thumb = optimize_thumbnail_url(raw_thumb);

    Some(Song {
        id: video_id,
        title,
        artist: artist.clone(),
        album: artist,
        duration,
        thumb,
        ..Default::default()
    })
}

fn extract_videos_from_value(val: &Value, songs: &mut Vec<Song>) {
    // 1. Direct videoRenderer or compactVideoRenderer
    if let Some(v) = val.get("videoRenderer").or_else(|| val.get("compactVideoRenderer")) {
        if let Some(song) = parse_video_item(v) {
            if !songs.iter().any(|s: &Song| s.id == song.id) {
                songs.push(song);
            }
        }
    }
    // 2. Modern lockupViewModel
    if let Some(v) = val.get("lockupViewModel") {
        if let Some(song) = parse_video_item(v) {
            if !songs.iter().any(|s: &Song| s.id == song.id) {
                songs.push(song);
            }
        }
    }
    // 3. Shelves & vertical list items
    if let Some(shelf_items) = val
        .pointer("/shelfRenderer/content/verticalListRenderer/items")
        .or_else(|| val.pointer("/shelfRenderer/content/expandedShelfContentsRenderer/items"))
        .and_then(|i| i.as_array())
    {
        for it in shelf_items {
            extract_videos_from_value(it, songs);
        }
    }
}

pub async fn search_songs(query: &str) -> Result<SearchPage, String> {
    let q_norm = query.trim().to_lowercase();
    if q_norm.is_empty() {
        return Ok(SearchPage {
            songs: Vec::new(),
            continuation_token: None,
        });
    }

    if let Ok(guard) = SEARCH_CACHE.read() {
        if let Some((page, ts)) = guard.get(&q_norm) {
            if ts.elapsed() < Duration::from_secs(15 * 60) {
                return Ok(page.clone());
            }
        }
    }

    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );
    headers.insert("X-Youtube-Client-Name", HeaderValue::from_static("1"));
    headers.insert("X-Youtube-Client-Version", HeaderValue::from_static("2.20240101.01.00"));

    let visitor_id = {
        VISITOR_SESSION.read().ok().and_then(|guard| guard.as_ref().map(|s| s.visitor_id.clone()))
    };

    let mut client_obj = json!({
        "clientName": "WEB",
        "clientVersion": "2.20240101.01.00",
        "hl": "en",
        "gl": "US"
    });
    if let Some(ref vid) = visitor_id {
        client_obj["visitorData"] = json!(vid);
        if let Ok(v_header) = HeaderValue::from_str(vid) {
            headers.insert("X-Goog-Visitor-Id", v_header);
        }
    }

    let payload = json!({
        "context": {
            "client": client_obj
        },
        "query": query
    });

    let resp = client
        .post("https://www.youtube.com/youtubei/v1/search")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to query YouTube: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    let mut songs = Vec::new();
    let mut continuation_token = None;

    if let Some(contents) = json_data
        .pointer("/contents/twoColumnSearchResultsRenderer/primaryContents/sectionListRenderer/contents")
        .and_then(|c| c.as_array())
    {
        for section in contents {
            if let Some(items) = section.pointer("/itemSectionRenderer/contents").and_then(|i| i.as_array()) {
                for item in items {
                    extract_videos_from_value(item, &mut songs);
                }
            } else {
                extract_videos_from_value(section, &mut songs);
            }

            if continuation_token.is_none() {
                if let Some(token) = section
                    .pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token")
                    .or_else(|| section.pointer("/itemSectionRenderer/continuations/0/nextContinuationData/continuation"))
                    .and_then(|t| t.as_str())
                {
                    continuation_token = Some(token.to_string());
                }
            }
        }
    }

    let page = SearchPage {
        songs,
        continuation_token,
    };

    if let Ok(mut guard) = SEARCH_CACHE.write() {
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(q_norm, (page.clone(), Instant::now()));
    }

    Ok(page)
}

pub async fn search_continuation(token: &str) -> Result<SearchPage, String> {
    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );
    headers.insert("X-Youtube-Client-Name", HeaderValue::from_static("1"));
    headers.insert("X-Youtube-Client-Version", HeaderValue::from_static("2.20240101.01.00"));

    let visitor_id = {
        VISITOR_SESSION.read().ok().and_then(|guard| guard.as_ref().map(|s| s.visitor_id.clone()))
    };

    let mut client_obj = json!({
        "clientName": "WEB",
        "clientVersion": "2.20240101.01.00",
        "hl": "en",
        "gl": "US"
    });
    if let Some(ref vid) = visitor_id {
        client_obj["visitorData"] = json!(vid);
        if let Ok(v_header) = HeaderValue::from_str(vid) {
            headers.insert("X-Goog-Visitor-Id", v_header);
        }
    }

    let payload = json!({
        "context": {
            "client": client_obj
        },
        "continuation": token
    });

    let resp = client
        .post("https://www.youtube.com/youtubei/v1/search")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to query YouTube continuation: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse continuation response: {}", e))?;

    let mut songs = Vec::new();
    let mut next_token = None;

    if let Some(actions) = json_data.pointer("/onResponseReceivedCommands").and_then(|a| a.as_array()) {
        for action in actions {
            if let Some(items) = action
                .pointer("/appendContinuationItemsAction/continuationItems")
                .and_then(|c| c.as_array())
            {
                for item in items {
                    extract_videos_from_value(item, &mut songs);
                    if let Some(contents) = item.pointer("/itemSectionRenderer/contents").and_then(|c| c.as_array()) {
                        for it in contents {
                            extract_videos_from_value(it, &mut songs);
                        }
                    }
                    if next_token.is_none() {
                        if let Some(tok) = item
                            .pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token")
                            .or_else(|| item.pointer("/itemSectionRenderer/continuations/0/nextContinuationData/continuation"))
                            .and_then(|t| t.as_str())
                        {
                            next_token = Some(tok.to_string());
                        }
                    }
                }
            }
        }
    }

    Ok(SearchPage {
        songs,
        continuation_token: next_token,
    })
}

pub async fn get_suggestions(query: &str) -> Result<Vec<String>, String> {
    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "input": query
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/music/get_search_suggestions")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to get suggestions: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse suggestions: {}", e))?;

    let mut suggestions = Vec::new();
    extract_suggestions(&json_data, &mut suggestions);

    Ok(suggestions)
}

fn extract_suggestions(val: &Value, out: &mut Vec<String>) {
    if let Value::Object(map) = val {
        if let Some(item) = map.get("searchSuggestionRenderer") {
            if let Some(runs) = item.pointer("/suggestion/runs").and_then(|r| r.as_array()) {
                let text: String = runs
                    .iter()
                    .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
                    .collect();
                if !text.is_empty() && !out.contains(&text) {
                    out.push(text);
                }
            }
        }
        for (_, v) in map {
            extract_suggestions(v, out);
        }
    } else if let Value::Array(arr) = val {
        for v in arr {
            extract_suggestions(v, out);
        }
    }
}

async fn get_or_refresh_visitor_session(client: &reqwest::Client, force_refresh: bool) -> Result<(String, String), String> {
    if !force_refresh {
        if let Ok(guard) = VISITOR_SESSION.read() {
            if let Some(session) = guard.as_ref() {
                if session.timestamp.elapsed() < Duration::from_secs(3 * 3600) {
                    return Ok((session.visitor_id.clone(), session.cookies.clone()));
                }
            }
        }
    }

    // Fast-path 1: Official lightweight visitor_id endpoint (~1.4 KB payload, ~450ms)
    let lightweight_payload = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20240101.01.00"
            }
        }
    });

    let lightweight_res = client
        .post("https://www.youtube.com/youtubei/v1/visitor_id")
        .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
        .header(
            USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        )
        .json(&lightweight_payload)
        .send()
        .await;

    if let Ok(resp) = lightweight_res {
        if resp.status().is_success() {
            let mut cookie_parts = Vec::new();
            for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
                if let Ok(s) = val.to_str() {
                    if let Some(part) = s.split(';').next() {
                        let trimmed = part.trim();
                        if trimmed.contains('=') {
                            cookie_parts.push(trimmed.to_string());
                        }
                    }
                }
            }
            let cookies_str = cookie_parts.join("; ");

            if let Ok(data) = resp.json::<Value>().await {
                if let Some(vid) = data.pointer("/responseContext/visitorData").and_then(|v| v.as_str()) {
                    if !vid.is_empty() {
                        let session = VisitorSession {
                            visitor_id: vid.to_string(),
                            cookies: cookies_str.clone(),
                            timestamp: Instant::now(),
                        };
                        if let Ok(mut guard) = VISITOR_SESSION.write() {
                            *guard = Some(session);
                        }
                        return Ok((vid.to_string(), cookies_str));
                    }
                }
            }
        }
    }

    // Fallback 2: Full desktop homepage HTML scrape
    let resp = client
        .get("https://www.youtube.com/")
        .header(
            USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        )
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("Failed to connect to YouTube: {}", e))?;

    let mut cookie_parts = Vec::new();
    for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(part) = s.split(';').next() {
                let trimmed = part.trim();
                if trimmed.contains('=') {
                    cookie_parts.push(trimmed.to_string());
                }
            }
        }
    }
    let cookies_str = cookie_parts.join("; ");

    let html = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read YouTube response: {}", e))?;

    let visitor_id = if let Some(pos) = html.find("\"VISITOR_DATA\":") {
        let rest = &html[pos + 15..];
        let rest_trimmed = rest.trim_start();
        if rest_trimmed.starts_with('"') {
            let after_quote = &rest_trimmed[1..];
            if let Some(end_quote) = after_quote.find('"') {
                after_quote[..end_quote].to_string()
            } else {
                String::new()
            }
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if visitor_id.is_empty() {
        return Err("Could not extract visitor token from YouTube".to_string());
    }

    let session = VisitorSession {
        visitor_id: visitor_id.clone(),
        cookies: cookies_str.clone(),
        timestamp: Instant::now(),
    };

    if let Ok(mut guard) = VISITOR_SESSION.write() {
        *guard = Some(session);
    }

    Ok((visitor_id, cookies_str))
}

pub async fn prewarm_session() {
    let client = &HTTP_CLIENT;
    let _ = get_or_refresh_visitor_session(client, false).await;
}

struct InnerTubeClientProfile {
    client_name: &'static str,
    client_version: &'static str,
    client_id: &'static str,
    device_make: &'static str,
    device_model: &'static str,
    os_name: &'static str,
    os_version: &'static str,
    user_agent: &'static str,
    origin: Option<&'static str>,
    use_cookies: bool,
}

const STREAM_CLIENT_PROFILES: &[InnerTubeClientProfile] = &[
    InnerTubeClientProfile {
        client_name: "VISIONOS",
        client_version: "1.02",
        client_id: "101",
        device_make: "Apple",
        device_model: "RealityDevice17,1",
        os_name: "visionOS",
        os_version: "26.5.23O471",
        user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        origin: Some("https://www.youtube.com"),
        use_cookies: false,
    },
    InnerTubeClientProfile {
        client_name: "ANDROID_VR",
        client_version: "1.65.10",
        client_id: "28",
        device_make: "Oculus",
        device_model: "Quest 3",
        os_name: "Android",
        os_version: "12L",
        user_agent: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
        origin: None,
        use_cookies: false,
    },
    InnerTubeClientProfile {
        client_name: "IOS",
        client_version: "20.10.4",
        client_id: "5",
        device_make: "Apple",
        device_model: "iPhone16,2",
        os_name: "iPhone",
        os_version: "18.3.2.22D82",
        user_agent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        origin: None,
        use_cookies: false,
    },
];

async fn fetch_player_json_for_profile(
    client: &reqwest::Client,
    profile: &InnerTubeClientProfile,
    video_id: &str,
    visitor_id: &str,
    cookies_str: &str,
) -> Result<Value, String> {
    let mut payload = json!({
        "context": {
            "client": {
                "clientName": profile.client_name,
                "clientVersion": profile.client_version,
                "deviceMake": profile.device_make,
                "deviceModel": profile.device_model,
                "osName": profile.os_name,
                "osVersion": profile.os_version,
                "hl": "en",
                "timeZone": "UTC",
                "utcOffsetMinutes": 0
            }
        },
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true
    });

    if profile.origin.is_some() {
        payload["playbackContext"] = json!({
            "contentPlaybackContext": {
                "html5Preference": "HTML5_PREF_WANTS"
            }
        });
    }

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        "X-Youtube-Client-Name",
        HeaderValue::from_static(profile.client_id),
    );
    headers.insert(
        "X-Youtube-Client-Version",
        HeaderValue::from_static(profile.client_version),
    );
    if let Some(origin) = profile.origin {
        headers.insert("Origin", HeaderValue::from_static(origin));
    }
    headers.insert(USER_AGENT, HeaderValue::from_static(profile.user_agent));
    if !visitor_id.is_empty() {
        if let Ok(v_header) = HeaderValue::from_str(visitor_id) {
            headers.insert("X-Goog-Visitor-Id", v_header);
        }
    }
    if profile.use_cookies && !cookies_str.is_empty() {
        if let Ok(c_header) = HeaderValue::from_str(cookies_str) {
            headers.insert("Cookie", c_header);
        }
    }

    let resp = client
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Player request failed ({}): {}", profile.client_name, e))?;

    let data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse player JSON ({}): {}", profile.client_name, e))?;

    let status = data
        .pointer("/playabilityStatus/status")
        .and_then(|s| s.as_str())
        .unwrap_or("");

    if status != "OK" {
        let reason = data
            .pointer("/playabilityStatus/reason")
            .and_then(|r| r.as_str())
            .unwrap_or(status);
        return Err(format!("Video not playable ({}): {}", profile.client_name, reason));
    }

    Ok(data)
}

async fn fetch_audio_stream_for_profile(
    client: &reqwest::Client,
    profile: &InnerTubeClientProfile,
    video_id: &str,
    visitor_id: &str,
    cookies_str: &str,
) -> Result<String, String> {
    let data = fetch_player_json_for_profile(client, profile, video_id, visitor_id, cookies_str).await?;

    if let Some(formats) = data
        .pointer("/streamingData/adaptiveFormats")
        .and_then(|f| f.as_array())
    {
        let audio_q = get_audio_quality();
        let mut audio_streams: Vec<(&Value, i64)> = formats
            .iter()
            .filter(|f| {
                let mime = f.get("mimeType").and_then(|m| m.as_str()).unwrap_or("");
                let has_url = f.get("url").and_then(|u| u.as_str()).is_some();
                mime.starts_with("audio/") && has_url
            })
            .map(|f| {
                let bitrate = f.get("bitrate").and_then(|b| b.as_i64()).unwrap_or(0);
                let mime = f.get("mimeType").and_then(|m| m.as_str()).unwrap_or("");
                let codec_bonus: i64 = if mime.contains("mp4a") || mime.contains("audio/mp4") {
                    35_000
                } else {
                    0
                };
                let score = match audio_q.as_str() {
                    "low" => -(bitrate - 64_000).abs() + codec_bonus / 3,
                    "standard" => -(bitrate - 128_000).abs() + codec_bonus / 2,
                    "high" => bitrate + codec_bonus,
                    _ => bitrate + codec_bonus + 15_000,
                };
                (f, score)
            })
            .collect();

        audio_streams.sort_by(|a, b| b.1.cmp(&a.1));

        if let Some((best, _)) = audio_streams.first() {
            if let Some(url) = best.get("url").and_then(|u| u.as_str()) {
                return Ok(url.to_string());
            }
        }
    }

    Err(format!(
        "No direct audio streams returned ({})",
        profile.client_name
    ))
}

#[derive(Clone)]
struct ResolvedVideoStream {
    stream_url: String,
    width: u32,
    height: u32,
    duration_secs: f64,
    is_static_art_track: bool,
}

fn extract_video_mp4_from_player(data: &Value) -> Option<ResolvedVideoStream> {
    let mv_type = data
        .pointer("/videoDetails/musicVideoType")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let author = data
        .pointer("/videoDetails/author")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let length_secs = data
        .pointer("/videoDetails/lengthSeconds")
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse::<f64>().ok())
                .or_else(|| v.as_f64())
        })
        .unwrap_or(0.0);

    let formats = data
        .pointer("/streamingData/adaptiveFormats")
        .and_then(|f| f.as_array())?;

    let mut video_candidates: Vec<(i64, String, u32, u32)> = Vec::new();
    for f in formats {
        let mime = f.get("mimeType").and_then(|m| m.as_str()).unwrap_or("");
        if !mime.starts_with("video/mp4") {
            continue;
        }
        let Some(url) = f.get("url").and_then(|u| u.as_str()) else {
            continue;
        };
        let w = f.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let h = f.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        if w < 240 || h < 180 {
            continue;
        }
        let video_q = get_video_quality();
        let height_score: i64 = match video_q.as_str() {
            "360p" => match h {
                340..=419 => 1200,
                240..=339 => 900,
                420..=540 => 700,
                541..=760 => 450,
                _ => 200,
            },
            "480p" => match h {
                420..=540 => 1200,
                340..=419 => 950,
                541..=760 => 780,
                240..=339 => 550,
                _ => 200,
            },
            "720p" => match h {
                640..=800 => 1200,
                420..=540 => 980,
                801..=1150 => 820,
                340..=419 => 700,
                _ => 200,
            },
            "1080p" => match h {
                960..=1150 => 1250,
                640..=800 => 1050,
                420..=540 => 860,
                340..=419 => 620,
                _ => 200,
            },
            _ => {
                #[cfg(any(target_os = "android", target_os = "ios"))]
                {
                    match h {
                        340..=419 => 1020,
                        420..=540 => 960,
                        240..=339 => 720,
                        541..=760 => 620,
                        _ => 300,
                    }
                }
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    match h {
                        420..=540 => 1000,
                        340..=419 => 950,
                        541..=760 => 780,
                        240..=339 => 550,
                        _ => 300,
                    }
                }
            }
        };
        let codec_bonus: i64 = if mime.contains("avc1") {
            350
        } else if mime.contains("mp4v") {
            100
        } else {
            0
        };
        let widescreen_bonus: i64 = if w > h { 150 } else { 0 };
        video_candidates.push((height_score + codec_bonus + widescreen_bonus, url.to_string(), w, h));
    }

    video_candidates.sort_by(|a, b| b.0.cmp(&a.0));
    let (_, stream_url, width, height) = video_candidates.into_iter().next()?;
    let is_square = width == height || (width as i32 - height as i32).abs() <= 4;
    let is_static_art_track =
        mv_type == "MUSIC_VIDEO_TYPE_ATV" || author.ends_with("- Topic") || is_square;

    Some(ResolvedVideoStream {
        stream_url,
        width,
        height,
        duration_secs: length_secs,
        is_static_art_track,
    })
}

async fn stream_supports_open_range(client: &reqwest::Client, url: &str) -> bool {
    let Ok(resp) = client
        .get(url)
        .header("Range", "bytes=0-1023")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() && resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return false;
    }
    let Ok(open_resp) = client
        .get(url)
        .header("Range", "bytes=0-")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return false;
    };
    open_resp.status().is_success() || open_resp.status() == reqwest::StatusCode::PARTIAL_CONTENT
}

async fn resolve_direct_video_stream(
    client: &reqwest::Client,
    video_id: &str,
    visitor_id: &str,
    cookies_str: &str,
) -> Option<ResolvedVideoStream> {
    // VISIONOS 1.02 serves unthrottled adaptive MP4s that accept direct HTML5 <video> open-ended Range requests without PoToken (ANDROID_VR/IOS 403 on bytes=0-)
    if let Some(visionos) = STREAM_CLIENT_PROFILES.first() {
        if let Ok(data) =
            fetch_player_json_for_profile(client, visionos, video_id, visitor_id, cookies_str).await
        {
            if let Some(stream) = extract_video_mp4_from_player(&data) {
                return Some(stream);
            }
        }
    }

    // Fallback profiles only accepted if their stream genuinely allows open-ended Range requests
    for idx in [1usize, 2] {
        if let Some(profile) = STREAM_CLIENT_PROFILES.get(idx) {
            if let Ok(data) =
                fetch_player_json_for_profile(client, profile, video_id, visitor_id, cookies_str).await
            {
                if let Some(stream) = extract_video_mp4_from_player(&data) {
                    if stream_supports_open_range(client, &stream.stream_url).await {
                        return Some(stream);
                    }
                }
            }
        }
    }
    None
}

async fn find_music_video_counterpart(
    song_id: &str,
    title: &str,
    artist: &str,
) -> Option<String> {
    // 1. Fast direct YouTube Music counterpart lookup via /next panel wrapper
    let next_body = json!({
        "videoId": song_id,
        "playlistId": format!("RDAMVM{}", song_id)
    });
    if let Ok(next_json) = post_ytmusic("next", next_body, None).await {
        if let Some(contents) = next_json
            .pointer("/contents/singleColumnMusicWatchNextResultsRenderer/tabbedRenderer/watchNextTabbedResultsRenderer/tabs/0/tabRenderer/content/musicQueueRenderer/content/playlistPanelRenderer/contents")
            .and_then(|v| v.as_array())
        {
            for item in contents.iter().take(3) {
                if let Some(wrapper) = item.get("playlistPanelVideoWrapperRenderer") {
                    if let Some(counterpart_id) = wrapper
                        .pointer("/counterpart/0/counterpartRenderer/playlistPanelVideoRenderer/videoId")
                        .and_then(|v| v.as_str())
                    {
                        if !counterpart_id.is_empty() && counterpart_id != song_id {
                            return Some(counterpart_id.to_string());
                        }
                    }
                }
            }
        }
    }

    // 2. Filtered YTM Video search fallback ("title artist") then broader query if empty
    let base_title = title
        .split('(')
        .next()
        .unwrap_or(title)
        .split('[')
        .next()
        .unwrap_or(title)
        .trim();
    let base_artist = artist
        .split(&[',', '&', '•'][..])
        .next()
        .unwrap_or(artist)
        .trim();
    if base_title.is_empty() {
        return None;
    }

    const YTMUSIC_FILTER_VIDEOS: &str = "EgWKAQIQAWoMEAMQBBAJEAoQBRAR";
    let orig_lower = title.to_lowercase();
    let title_tokens: Vec<String> = base_title
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(|w| w.to_string())
        .collect();

    let search_queries: [(&str, Option<&str>, String); 3] = [
        (
            "filtered",
            Some(YTMUSIC_FILTER_VIDEOS),
            format!("{} {}", base_title, base_artist).trim().to_string(),
        ),
        (
            "broad_official",
            None,
            format!("{} {} official video", base_title, base_artist).trim().to_string(),
        ),
        (
            "broad_any",
            None,
            format!("{} {} live visualizer", base_title, base_artist).trim().to_string(),
        ),
    ];

    for (_stage, filter, query) in search_queries {
        let Ok(j) = run_ytm_search(&query, filter).await else {
            continue;
        };
        let mut best_cand: Option<(i32, String)> = None;
        for section in extract_ytm_search_sections(&j) {
            let Some(items) = section.pointer("/musicShelfRenderer/contents").and_then(|v| v.as_array()) else {
                continue;
            };
            for item in items.iter().take(8) {
                let Some(r) = item.get("musicResponsiveListItemRenderer") else {
                    continue;
                };
                let Some(cand_id) = r
                    .pointer("/playlistItemData/videoId")
                    .or_else(|| r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId"))
                    .and_then(|v| v.as_str())
                else {
                    continue;
                };
                if cand_id.is_empty() || cand_id == song_id {
                    continue;
                }
                let cand_title = join_runs_text(r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text")).to_lowercase();
                let cand_sub = join_runs_text(r.pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text")).to_lowercase();
                if cand_title.is_empty() {
                    continue;
                }
                let blocked_terms = ["karaoke", "reaction", "cover", "1 hour", "slowed", "nightcore"];
                if blocked_terms.iter().any(|t| cand_title.contains(t) && !orig_lower.contains(t)) {
                    continue;
                }
                if cand_sub.contains("- topic") {
                    continue;
                }
                if !title_tokens.is_empty() && !title_tokens.iter().any(|tok| cand_title.contains(tok)) {
                    continue;
                }
                let mut score = 0i32;
                if cand_title.contains("official") || cand_title.contains("music video") {
                    score += 40;
                }
                if cand_title.contains("visualizer") || cand_title.contains("live") {
                    score += 15;
                }
                if !base_artist.is_empty() && cand_sub.contains(&base_artist.to_lowercase()) {
                    score += 25;
                }
                if cand_title.contains("lyric") && !orig_lower.contains("lyric") {
                    score -= 30;
                }
                if best_cand.as_ref().map_or(true, |(best_score, _)| score > *best_score) {
                    best_cand = Some((score, cand_id.to_string()));
                }
            }
        }
        if let Some((_, id)) = best_cand {
            return Some(id);
        }
    }
    None
}

fn parse_json_f64(val: Option<&Value>) -> Option<f64> {
    val.and_then(|v| {
        v.as_f64()
            .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
    })
}

fn collect_heatmap_markers(val: &Value, out: &mut Vec<(f64, f64, f64)>) {
    match val {
        Value::Object(map) => {
            if let Some(hm) = map.get("heatMarkerRenderer") {
                if let (Some(start_ms), Some(dur_ms), Some(intensity)) = (
                    parse_json_f64(hm.get("timeRangeStartMillis")),
                    parse_json_f64(hm.get("markerDurationMillis")),
                    parse_json_f64(hm.get("heatMarkerIntensityScoreNormalized")),
                ) {
                    if start_ms >= 0.0 && dur_ms > 0.0 && intensity >= 0.0 {
                        out.push((start_ms / 1000.0, dur_ms / 1000.0, intensity));
                    }
                }
            } else if let Some(markers) = val
                .pointer("/markersList/markers")
                .and_then(|v| v.as_array())
            {
                for m in markers {
                    if let (Some(start_ms), Some(dur_ms), Some(intensity)) = (
                        parse_json_f64(m.get("startMillis")),
                        parse_json_f64(m.get("durationMillis")),
                        parse_json_f64(m.get("intensityScoreNormalized")),
                    ) {
                        if start_ms >= 0.0 && dur_ms > 0.0 && intensity >= 0.0 {
                            out.push((start_ms / 1000.0, dur_ms / 1000.0, intensity));
                        }
                    }
                }
            }
            for v in map.values() {
                collect_heatmap_markers(v, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_heatmap_markers(v, out);
            }
        }
        _ => {}
    }
}

fn select_best_heatmap_window(markers: &mut [(f64, f64, f64)], safe_dur: f64) -> Option<(f64, f64)> {
    markers.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    if markers.len() < 4 {
        return None;
    }

    let min_start = (safe_dur * 0.06).max(3.0);
    let max_end = (safe_dur * 0.92).max(min_start + 12.0);
    let mut best_score = -1.0f64;
    let mut best_center = safe_dur * 0.4;

    for (i, &(s_i, _, _)) in markers.iter().enumerate() {
        if s_i < min_start || s_i > max_end {
            continue;
        }
        // Sliding ~12s intensity window so transient 1s click spikes don't win over real chorus peaks
        let mut weighted_sum = 0.0f64;
        let mut total_dur = 0.0f64;
        let mut peak_val = 0.0f64;
        for &(s_j, d_j, val_j) in &markers[i..] {
            if s_j - s_i > 12.0 {
                break;
            }
            weighted_sum += val_j * d_j;
            total_dur += d_j;
            if val_j > peak_val {
                peak_val = val_j;
            }
        }
        if total_dur > 0.0 {
            let score = (weighted_sum / total_dur) * 0.75 + peak_val * 0.25;
            if score > best_score {
                best_score = score;
                best_center = s_i + (total_dur.min(12.0) * 0.45);
            }
        }
    }

    if best_score < 0.0 {
        return None;
    }

    let clip_len = 14.0f64.min((safe_dur - 4.0).max(6.0));
    let start = (best_center - clip_len * 0.35)
        .max(min_start)
        .min((safe_dur - clip_len - 2.0).max(0.0));
    let end = (start + clip_len).min((safe_dur - 1.5).max(start + 5.0));
    Some((start, end))
}

async fn resolve_best_video_window(
    client: &reqwest::Client,
    video_id: &str,
    duration_secs: f64,
) -> (f64, f64, String) {
    let safe_dur = if duration_secs > 10.0 { duration_secs } else { 180.0 };
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        ),
    );
    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20250101.00.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "videoId": video_id
    });

    if let Ok(resp) = client
        .post("https://www.youtube.com/youtubei/v1/next?prettyPrint=false")
        .headers(headers)
        .json(&payload)
        .send()
        .await
    {
        if let Ok(json_data) = resp.json::<Value>().await {
            let mut markers: Vec<(f64, f64, f64)> = Vec::new();
            collect_heatmap_markers(&json_data, &mut markers);
            if let Some((start, end)) = select_best_heatmap_window(&mut markers, safe_dur) {
                return (start, end, "heatmap".to_string());
            }
        }
    }

    // Smart dynamic fallback avoiding intro splash and outro credits
    let clip_len = 14.0f64.min((safe_dur - 4.0).max(6.0));
    let start = (safe_dur * 0.36).max(4.0).min((safe_dur - clip_len - 2.0).max(0.0));
    let end = (start + clip_len).min((safe_dur - 1.5).max(start + 5.0));
    (start, end, "mid".to_string())
}

pub async fn resolve_song_video_highlight(
    song_id: &str,
    title: &str,
    artist: &str,
) -> Result<Option<SongVideoHighlight>, String> {
    let clean_id = song_id.trim();
    if clean_id.is_empty() {
        return Ok(None);
    }

    let video_q = get_video_quality();
    if video_q == "off" {
        return Ok(None);
    }
    let cache_key = format!("{}::{}", clean_id, video_q);

    if let Ok(guard) = VIDEO_HIGHLIGHT_CACHE.read() {
        if let Some((cached, ts)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(2 * 3600) {
                return Ok(cached.clone());
            }
        }
    }

    let client = &HTTP_CLIENT;
    let (visitor_id, cookies_str) = get_or_refresh_visitor_session(client, false)
        .await
        .unwrap_or_else(|_| (String::new(), String::new()));

    let mut chosen_video_id = clean_id.to_string();
    let mut chosen_stream = resolve_direct_video_stream(client, clean_id, &visitor_id, &cookies_str).await;

    let needs_counterpart = match &chosen_stream {
        None => true,
        Some(st) => st.is_static_art_track,
    };

    if needs_counterpart {
        if let Some(counterpart_id) = find_music_video_counterpart(clean_id, title, artist).await {
            if let Some(alt_stream) =
                resolve_direct_video_stream(client, &counterpart_id, &visitor_id, &cookies_str).await
            {
                if !alt_stream.is_static_art_track {
                    chosen_video_id = counterpart_id;
                    chosen_stream = Some(alt_stream);
                }
            }
        }
    }

    let result = match chosen_stream {
        Some(st) if !st.is_static_art_track => {
            let (start_secs, end_secs, source) =
                resolve_best_video_window(client, &chosen_video_id, st.duration_secs).await;
            Some(SongVideoHighlight {
                song_id: clean_id.to_string(),
                video_id: chosen_video_id,
                stream_url: st.stream_url,
                start_secs,
                end_secs,
                duration_secs: st.duration_secs,
                width: st.width,
                height: st.height,
                source,
            })
        }
        _ => None,
    };

    if let Ok(mut guard) = VIDEO_HIGHLIGHT_CACHE.write() {
        if guard.len() >= 48 {
            guard.clear();
        }
        guard.insert(cache_key, (result.clone(), Instant::now()));
    }

    Ok(result)
}

pub async fn resolve_stream_url_innertube(video_id: &str) -> Result<String, String> {
    resolve_stream_url_innertube_with_options(video_id, false).await
}

pub async fn resolve_stream_url_innertube_with_options(
    video_id: &str,
    rotate_profiles: bool,
) -> Result<String, String> {
    let client = &HTTP_CLIENT;
    let mut last_err = "No direct audio streams returned".to_string();
    let profile_count = STREAM_CLIENT_PROFILES.len();
    let start_offset = if rotate_profiles && profile_count > 1 {
        1
    } else {
        0
    };

    for attempt in 0..2 {
        let force_refresh = attempt > 0 || rotate_profiles;
        let (visitor_id, cookies_str) =
            match get_or_refresh_visitor_session(client, force_refresh).await {
                Ok(v) => v,
                Err(e) => {
                    last_err = e;
                    continue;
                }
            };

        for step in 0..profile_count {
            let profile = &STREAM_CLIENT_PROFILES[(start_offset + step) % profile_count];
            match fetch_audio_stream_for_profile(
                client,
                profile,
                video_id,
                &visitor_id,
                &cookies_str,
            )
            .await
            {
                Ok(url) => return Ok(url),
                Err(e) => last_err = e,
            }
        }
    }

    Err(last_err)
}

pub fn invalidate_stream_cache(video_id: &str) {
    let prefix = format!("{}::", video_id);
    if let Ok(mut cache) = STREAM_CACHE.write() {
        cache.remove(video_id);
        cache.retain(|k, _| !k.starts_with(&prefix));
    }
}

pub async fn resolve_stream_url(video_id: &str) -> Result<String, String> {
    resolve_stream_url_force(video_id, false).await
}

pub async fn resolve_stream_url_force(video_id: &str, force_fresh: bool) -> Result<String, String> {
    let audio_q = get_audio_quality();
    let cache_key = format!("{}::{}", video_id, audio_q);
    // 1. Check ultra-fast in-memory stream cache
    if force_fresh {
        invalidate_stream_cache(video_id);
    } else if let Ok(cache) = STREAM_CACHE.read() {
        if let Some((cached_url, instant)) = cache.get(&cache_key) {
            if instant.elapsed() < Duration::from_secs(4 * 3600) {
                return Ok(cached_url.clone());
            }
        }
    }

    // 2. Try native ultra-fast InnerTube stream extractor first (works everywhere, zero external dependencies)
    match resolve_stream_url_innertube_with_options(video_id, force_fresh).await {
        Ok(stream_url) => {
            if let Ok(mut cache) = STREAM_CACHE.write() {
                cache.insert(cache_key, (stream_url.clone(), Instant::now()));
            }
            return Ok(stream_url);
        }
        Err(err) => {
            eprintln!("[Native Stream Warning] {}. Falling back...", err);
        }
    }

    // 3. Desktop fallback: yt-dlp if available on PATH (Windows, Linux, macOS)
    #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
    {
        let video_id_owned = video_id.to_string();
        let url = format!("https://www.youtube.com/watch?v={}", video_id_owned);

        let stream_url = tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new("yt-dlp");
            cmd.env("PYTHONHTTPSVERIFY", "0");
            cmd.args(["--no-playlist", "--no-warnings", "-f", "ba[ext=m4a]/ba", "-g", &url]);
            #[cfg(target_os = "windows")]
            cmd.creation_flags(CREATE_NO_WINDOW);

            let output = cmd.output().map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    "Stream fallback unavailable (yt-dlp not found)".to_string()
                } else {
                    format!("Failed to execute stream resolver: {}", e)
                }
            })?;

            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr);
                return Err(format!("Stream extractor error: {}", err));
            }

            let stdout = String::from_utf8_lossy(&output.stdout);
            let stream_url = stdout
                .lines()
                .find(|line| line.starts_with("http"))
                .ok_or_else(|| "No valid audio stream URL returned".to_string())?
                .trim()
                .to_string();

            Ok(stream_url)
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))??;

        if let Ok(mut cache) = STREAM_CACHE.write() {
            cache.insert(cache_key, (stream_url.clone(), Instant::now()));
        }

        return Ok(stream_url);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    Err("Failed to resolve audio stream URL".to_string())
}

fn parse_playlist_panel_video(r: &Value, skip_id: Option<&str>) -> Option<Song> {
    let id = r.get("videoId").and_then(|i| i.as_str())?;
    if let Some(skip) = skip_id {
        if id == skip {
            return None;
        }
    }

    let raw_title = r
        .pointer("/title/runs/0/text")
        .or_else(|| r.pointer("/title/simpleText"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    let raw_artist = extract_artist_from_value(r);
    let (title, artist) = clean_title_and_artist(raw_title, &raw_artist);

    let duration = r
        .pointer("/lengthText/runs/0/text")
        .or_else(|| r.pointer("/lengthText/simpleText"))
        .and_then(|t| t.as_str())
        .unwrap_or("--:--")
        .trim()
        .to_string();

    let raw_thumb = r
        .pointer("/thumbnail/thumbnails")
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.last())
        .and_then(|th| th.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("");
    let thumb = optimize_thumbnail_url(raw_thumb);

    if !id.is_empty() && !title.is_empty() {
        Some(Song {
            id: id.to_string(),
            title,
            artist: artist.clone(),
            album: artist,
            duration,
            thumb,
            ..Default::default()
        })
    } else {
        None
    }
}

pub async fn get_similar_songs(video_id: &str) -> Result<SearchPage, String> {
    let seed_id = if video_id.trim().is_empty() {
        // High-engagement global track to kickstart addictive recommendations
        "kJQP7kiw5Fk"
    } else {
        video_id.trim()
    };

    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let playlist_id = format!("RDAMVM{}", seed_id);
    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "videoId": seed_id,
        "playlistId": playlist_id
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/next")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch recommendations: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse recommendations JSON: {}", e))?;

    let mut songs = Vec::new();

    if let Some(queue) = json_data
        .pointer("/contents/singleColumnMusicWatchNextResultsRenderer/tabbedRenderer/watchNextTabbedResultsRenderer/tabs/0/tabRenderer/content/musicQueueRenderer/content/playlistPanelRenderer/contents")
        .and_then(|c| c.as_array())
    {
        for item in queue {
            if let Some(r) = item.get("playlistPanelVideoRenderer") {
                let filter = if video_id.trim().is_empty() { None } else { Some(seed_id) };
                if let Some(song) = parse_playlist_panel_video(r, filter) {
                    if !songs.iter().any(|s: &Song| s.id == song.id) {
                        songs.push(song);
                    }
                }
            }
        }
    }

    let mut continuation_token = json_data
        .pointer("/contents/singleColumnMusicWatchNextResultsRenderer/tabbedRenderer/watchNextTabbedResultsRenderer/tabs/0/tabRenderer/content/musicQueueRenderer/content/playlistPanelRenderer/continuations/0/nextRadioContinuationData/continuation")
        .or_else(|| json_data.pointer("/contents/singleColumnMusicWatchNextResultsRenderer/tabbedRenderer/watchNextTabbedResultsRenderer/tabs/0/tabRenderer/content/musicQueueRenderer/content/playlistPanelRenderer/continuations/0/nextContinuationData/continuation"))
        .and_then(|t| t.as_str())
        .map(|s| s.to_string());

    if songs.is_empty() {
        if let Ok(page) = search_songs("Top Hits Global").await {
            songs = page.songs;
            continuation_token = page.continuation_token;
        }
    }

    Ok(SearchPage {
        songs,
        continuation_token,
    })
}

pub async fn get_more_similar_songs(token: &str) -> Result<SearchPage, String> {
    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "continuation": token
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/next")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch continuation recommendations: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse continuation JSON: {}", e))?;

    let mut songs = Vec::new();

    if let Some(contents) = json_data
        .pointer("/continuationContents/playlistPanelContinuation/contents")
        .and_then(|c| c.as_array())
    {
        for item in contents {
            if let Some(r) = item.get("playlistPanelVideoRenderer") {
                if let Some(song) = parse_playlist_panel_video(r, None) {
                    if !songs.iter().any(|s: &Song| s.id == song.id) {
                        songs.push(song);
                    }
                }
            }
        }
    }

    let next_token = json_data
        .pointer("/continuationContents/playlistPanelContinuation/continuations/0/nextRadioContinuationData/continuation")
        .or_else(|| json_data.pointer("/continuationContents/playlistPanelContinuation/continuations/0/nextContinuationData/continuation"))
        .and_then(|t| t.as_str())
        .map(|s| s.to_string());

    Ok(SearchPage {
        songs,
        continuation_token: next_token,
    })
}

fn is_separator_run(text: &str) -> bool {
    let t = text.trim();
    t == "•" || t == "·" || t == "|"
}

fn is_media_type_label(text: &str) -> bool {
    matches!(
        text.trim().to_lowercase().as_str(),
        "song" | "video" | "episode" | "podcast" | "artist" | "album" | "single" | "ep" | "playlist"
    )
}

fn is_plays_or_views(text: &str) -> bool {
    let lower = text.trim().to_lowercase();
    lower.ends_with("plays")
        || lower.ends_with("views")
        || lower.ends_with("subscribers")
        || lower.ends_with("monthly listeners")
}

fn extract_flex_song_metadata(
    runs: &[Value],
) -> (String, Option<String>, String, Option<String>, Option<String>) {
    let mut artist_parts: Vec<String> = Vec::new();
    let mut artist_id: Option<String> = None;
    let mut album = String::new();
    let mut album_id: Option<String> = None;
    let mut duration: Option<String> = None;

    let mut segments: Vec<Vec<&Value>> = Vec::new();
    let mut current: Vec<&Value> = Vec::new();
    for run in runs {
        let text = run.get("text").and_then(|t| t.as_str()).unwrap_or("");
        if is_separator_run(text) {
            if !current.is_empty() {
                segments.push(std::mem::take(&mut current));
            }
        } else {
            current.push(run);
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }

    for seg in &segments {
        let joined: String = seg
            .iter()
            .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
            .collect::<String>()
            .trim()
            .to_string();
        if joined.is_empty() || is_media_type_label(&joined) || is_plays_or_views(&joined) {
            continue;
        }
        if is_valid_duration(&joined) {
            duration = Some(joined);
            continue;
        }

        let mut seg_browse_id: Option<String> = None;
        let mut seg_page_type: Option<String> = None;
        for r in seg {
            if let Some(bid) = r
                .pointer("/navigationEndpoint/browseEndpoint/browseId")
                .and_then(|v| v.as_str())
            {
                if seg_browse_id.is_none() {
                    seg_browse_id = Some(bid.to_string());
                }
            }
            if let Some(pt) = r
                .pointer("/navigationEndpoint/browseEndpoint/browseEndpointContextSupportedConfigs/browseEndpointContextMusicConfig/pageType")
                .and_then(|v| v.as_str())
            {
                if seg_page_type.is_none() {
                    seg_page_type = Some(pt.to_string());
                }
            }
        }

        let is_album_seg = seg_page_type.as_deref() == Some("MUSIC_PAGE_TYPE_ALBUM")
            || seg_browse_id.as_deref().map(|b| b.starts_with("MPRE")).unwrap_or(false);
        let is_artist_seg = seg_page_type.as_deref() == Some("MUSIC_PAGE_TYPE_ARTIST")
            || seg_browse_id.as_deref().map(|b| b.starts_with("UC")).unwrap_or(false);

        if is_album_seg {
            if album.is_empty() {
                album = joined;
                album_id = seg_browse_id;
            }
        } else if is_artist_seg || artist_parts.is_empty() {
            artist_parts.push(joined);
            if artist_id.is_none()
                && (seg_browse_id.as_deref().map(|b| b.starts_with("UC")).unwrap_or(false)
                    || seg_page_type.as_deref() == Some("MUSIC_PAGE_TYPE_ARTIST"))
            {
                artist_id = seg_browse_id;
            }
        } else if album.is_empty()
            && !(joined.len() == 4 && joined.chars().all(|c| c.is_ascii_digit()))
        {
            album = joined;
            if album_id.is_none()
                && seg_browse_id.as_deref().map(|b| b.starts_with("MPRE")).unwrap_or(false)
            {
                album_id = seg_browse_id;
            }
        }
    }

    (artist_parts.join(", "), artist_id, album, album_id, duration)
}

fn parse_music_responsive_list_item(r: &Value) -> Option<Song> {
    let id = r
        .pointer("/playlistItemData/videoId")
        .or_else(|| {
            r.pointer(
                "/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/watchEndpoint/videoId",
            )
        })
        .or_else(|| r.pointer("/navigationEndpoint/watchEndpoint/videoId"))
        .or_else(|| {
            r.pointer(
                "/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId",
            )
        })
        .and_then(|v| v.as_str())?;

    if id.is_empty() {
        return None;
    }

    let raw_title = r
        .pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/text")
        .or_else(|| r.pointer("/title/runs/0/text"))
        .or_else(|| r.pointer("/title/simpleText"))
        .and_then(|t| t.as_str())
        .unwrap_or("");

    let flex1_runs = r
        .pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs")
        .and_then(|v| v.as_array());
    let flex2_runs = r
        .pointer("/flexColumns/2/musicResponsiveListItemFlexColumnRenderer/text/runs")
        .and_then(|v| v.as_array());

    let (parsed_artist, mut artist_id, mut album, mut album_id, mut parsed_dur) = flex1_runs
        .map(|runs| extract_flex_song_metadata(runs))
        .unwrap_or_else(|| {
            let fallback = r
                .pointer("/subtitle/runs/0/text")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .to_string();
            (fallback, None, String::new(), None, None)
        });

    if let Some(runs2) = flex2_runs {
        let (_, a2_id, alb2, alb2_id, dur2) = extract_flex_song_metadata(runs2);
        if artist_id.is_none() {
            artist_id = a2_id;
        }
        if album.is_empty() && !alb2.is_empty() {
            album = alb2;
        }
        if album_id.is_none() {
            album_id = alb2_id;
        }
        if parsed_dur.is_none() {
            parsed_dur = dur2;
        }
    }

    let (title, artist) = clean_title_and_artist(raw_title, &parsed_artist);
    if album.is_empty() {
        album = artist.clone();
    }

    let duration = r
        .pointer("/fixedColumns/0/musicResponsiveListItemFixedColumnRenderer/text/runs/0/text")
        .and_then(|d| d.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(parsed_dur)
        .unwrap_or_else(|| "--:--".to_string());

    let raw_thumb = r
        .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
        .or_else(|| r.pointer("/thumbnail/thumbnails"))
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.last())
        .and_then(|th| th.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("");
    let thumb = optimize_thumbnail_url(raw_thumb);

    if !title.is_empty() {
        Some(Song {
            id: id.to_string(),
            title,
            artist,
            album,
            duration,
            thumb,
            artist_id,
            album_id,
        })
    } else {
        None
    }
}

pub async fn get_charts_feed(country_code: Option<&str>) -> Result<Vec<Song>, String> {
    let gl = match country_code {
        Some(c)
            if !c.trim().is_empty()
                && c.to_uppercase() != "GLOBAL"
                && c.to_uppercase() != "AUTO" =>
        {
            c.trim().to_uppercase()
        }
        _ => "US".to_string(),
    };

    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": gl
            }
        },
        "browseId": "FEmusic_charts"
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/browse")
        .headers(headers.clone())
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Charts request failed: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Charts JSON parse failed: {}", e))?;

    let mut songs = Vec::new();
    let mut playlist_id: Option<String> = None;

    if let Some(contents) = json_data
        .pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents")
        .and_then(|c| c.as_array())
    {
        for section in contents {
            if let Some(carousel) = section.get("musicCarouselShelfRenderer") {
                if let Some(items) = carousel.get("contents").and_then(|i| i.as_array()) {
                    for it in items {
                        if playlist_id.is_none() {
                            if let Some(browse_id) = it
                                .pointer("/musicTwoRowItemRenderer/navigationEndpoint/browseEndpoint/browseId")
                                .and_then(|b| b.as_str())
                            {
                                playlist_id = Some(browse_id.to_string());
                                break;
                            }
                        }
                    }
                }
            }
            if playlist_id.is_some() {
                break;
            }
        }
    }

    let target_playlist = playlist_id.unwrap_or_else(|| "VLPL4fGSI1pDJn6O1LS0XSdF3RyO0Rq_LDeI".to_string());

    let playlist_payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": gl
            }
        },
        "browseId": target_playlist
    });

    if let Ok(pl_resp) = client
        .post("https://music.youtube.com/youtubei/v1/browse")
        .headers(headers)
        .json(&playlist_payload)
        .send()
        .await
    {
        if let Ok(pl_json) = pl_resp.json::<Value>().await {
            if let Some(items) = pl_json
                .pointer("/contents/twoColumnBrowseResultsRenderer/secondaryContents/sectionListRenderer/contents/0/musicPlaylistShelfRenderer/contents")
                .or_else(|| pl_json.pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicPlaylistShelfRenderer/contents"))
                .and_then(|c| c.as_array())
            {
                for it in items {
                    if let Some(r) = it.get("musicResponsiveListItemRenderer") {
                        if let Some(song) = parse_music_responsive_list_item(r) {
                            if !songs.iter().any(|s: &Song| s.id == song.id) {
                                songs.push(song);
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(songs)
}

pub async fn get_explore_trending(country_code: Option<&str>) -> Result<Vec<Song>, String> {
    let gl = match country_code {
        Some(c)
            if !c.trim().is_empty()
                && c.to_uppercase() != "GLOBAL"
                && c.to_uppercase() != "AUTO" =>
        {
            c.trim().to_uppercase()
        }
        _ => "US".to_string(),
    };

    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": gl
            }
        },
        "browseId": "FEmusic_explore"
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/browse")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Explore request failed: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Explore JSON parse failed: {}", e))?;

    let mut songs = Vec::new();

    if let Some(sections) = json_data
        .pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents")
        .and_then(|c| c.as_array())
    {
        for s in sections {
            if let Some(carousel) = s.get("musicCarouselShelfRenderer") {
                let title = carousel
                    .pointer("/header/musicCarouselShelfBasicHeaderRenderer/title/runs/0/text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");

                if title.to_lowercase().contains("trending") {
                    if let Some(items) = carousel.get("contents").and_then(|i| i.as_array()) {
                        for it in items {
                            if let Some(r) = it.get("musicResponsiveListItemRenderer") {
                                if let Some(song) = parse_music_responsive_list_item(r) {
                                    if !songs.iter().any(|s: &Song| s.id == song.id) {
                                        songs.push(song);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(songs)
}

pub async fn get_trending_feed(country_code: Option<&str>, mood: Option<&str>) -> Result<SearchPage, String> {
    let mut songs = Vec::new();
    let mood_str = mood.unwrap_or("all").trim().to_lowercase();

    if mood_str == "charts" {
        if let Ok(chart_songs) = get_charts_feed(country_code).await {
            songs.extend(chart_songs);
        }
    } else if mood_str == "viral" || mood_str == "all" {
        if let Ok(explore_songs) = get_explore_trending(country_code).await {
            for s in explore_songs {
                if !songs.iter().any(|ex: &Song| ex.id == s.id) {
                    songs.push(s);
                }
            }
        }
        if let Ok(chart_songs) = get_charts_feed(country_code).await {
            for s in chart_songs {
                if !songs.iter().any(|ex: &Song| ex.id == s.id) {
                    songs.push(s);
                }
            }
        }
    } else {
        let query = match mood_str.as_str() {
            "late_night" => "Late Night Vibes Dark Pop Lo-Fi Melodies 2026",
            "chill" => "Chill Acoustic Relaxing Peaceful Vibes 2026",
            "energy" => "High Energy Workout Gym Motivation Bass Phonk 2026",
            "party" => "Party Hits Viral Club Dance Anthems 2026",
            "early_morning" => "Morning Acoustic Warm Sunshine Uplifting Chill 2026",
            "morning" => "Deep Focus Modern Energy Pop Hits 2026",
            "afternoon" => "Trending Midday Hits Global Pop 2026",
            "evening" => "Sunset Golden Hour Indie R&B Chill 2026",
            _ => "Trending Music Hits 2026",
        };

        if let Ok(search_res) = search_songs(query).await {
            songs.extend(search_res.songs);
        }
    }

    if songs.len() < 10 {
        let fallback_query = format!("Top Trending Hits {} 2026", country_code.unwrap_or("Global"));
        if let Ok(page) = search_songs(&fallback_query).await {
            for s in page.songs {
                if !songs.iter().any(|ex: &Song| ex.id == s.id) {
                    songs.push(s);
                }
            }
        }
    }

    Ok(SearchPage {
        songs,
        continuation_token: None,
    })
}

fn parse_music_two_row_item(r: &Value) -> Option<Song> {
    let id = r
        .pointer("/navigationEndpoint/watchEndpoint/videoId")
        .or_else(|| r.pointer("/title/runs/0/navigationEndpoint/watchEndpoint/videoId"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            r.pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails/0/url")
                .and_then(|u| u.as_str())
                .and_then(|u| {
                    if let Some(pos) = u.find("/vi/") {
                        let sub = &u[pos + 4..];
                        if let Some(slash) = sub.find('/') {
                            return Some(&sub[..slash]);
                        }
                    }
                    None
                })
        })?;

    if id.is_empty() {
        return None;
    }

    let raw_title = r
        .pointer("/title/runs/0/text")
        .or_else(|| r.pointer("/title/simpleText"))
        .and_then(|t| t.as_str())
        .unwrap_or("");

    let raw_artist = r
        .pointer("/subtitle/runs/0/text")
        .or_else(|| r.pointer("/subtitle/simpleText"))
        .and_then(|t| t.as_str())
        .unwrap_or("");

    let (title, artist) = clean_title_and_artist(raw_title, raw_artist);

    let raw_thumb = r
        .pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails")
        .or_else(|| r.pointer("/thumbnail/thumbnails"))
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.last())
        .and_then(|th| th.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("");
    let thumb = optimize_thumbnail_url(raw_thumb);

    if !title.is_empty() {
        Some(Song {
            id: id.to_string(),
            title,
            artist: artist.clone(),
            album: artist,
            duration: "--:--".to_string(),
            thumb,
            ..Default::default()
        })
    } else {
        None
    }
}

pub async fn get_new_releases(country_code: Option<&str>) -> Result<Vec<Song>, String> {
    let gl = match country_code {
        Some(c)
            if !c.trim().is_empty()
                && c.to_uppercase() != "GLOBAL"
                && c.to_uppercase() != "AUTO" =>
        {
            c.trim().to_uppercase()
        }
        _ => "US".to_string(),
    };

    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "en",
                "gl": gl
            }
        },
        "browseId": "FEmusic_explore"
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/browse")
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("New releases request failed: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("New releases parse failed: {}", e))?;

    let mut songs = Vec::new();

    if let Some(sections) = json_data
        .pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents")
        .and_then(|c| c.as_array())
    {
        for s in sections {
            if let Some(carousel) = s.get("musicCarouselShelfRenderer") {
                let title = carousel
                    .pointer("/header/musicCarouselShelfBasicHeaderRenderer/title/runs/0/text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .to_lowercase();

                if title.contains("new music videos") || title.contains("new albums & singles") {
                    if let Some(items) = carousel.get("contents").and_then(|i| i.as_array()) {
                        for it in items {
                            if let Some(r) = it.get("musicResponsiveListItemRenderer") {
                                if let Some(song) = parse_music_responsive_list_item(r) {
                                    if !songs.iter().any(|s: &Song| s.id == song.id) {
                                        songs.push(song);
                                    }
                                }
                            } else if let Some(r) = it.get("musicTwoRowItemRenderer") {
                                if let Some(song) = parse_music_two_row_item(r) {
                                    if !songs.iter().any(|s: &Song| s.id == song.id) {
                                        songs.push(song);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(songs)
}


enum PlaylistSource {
    YouTube(String),
    Spotify { id: String, is_album: bool },
}

fn parse_playlist_url(input: &str) -> Result<PlaylistSource, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("Please enter a playlist URL or ID".to_string());
    }

    // 1. Spotify
    if raw.contains("spotify.com") || raw.starts_with("spotify:") {
        let is_album = raw.contains("/album/") || raw.starts_with("spotify:album:");
        let parts: Vec<&str> = if raw.contains("/playlist/") {
            raw.split("/playlist/").collect()
        } else if raw.contains("/album/") {
            raw.split("/album/").collect()
        } else if raw.contains("spotify:playlist:") {
            raw.split("spotify:playlist:").collect()
        } else if raw.contains("spotify:album:") {
            raw.split("spotify:album:").collect()
        } else {
            return Err("Unsupported Spotify link. Please provide a playlist or album link.".to_string());
        };

        if parts.len() < 2 {
            return Err("Invalid Spotify URL format".to_string());
        }

        let after = parts[1];
        let id: String = after.chars().take_while(|c| c.is_alphanumeric()).collect();
        if id.is_empty() {
            return Err("Could not extract Spotify playlist ID".to_string());
        }

        return Ok(PlaylistSource::Spotify { id, is_album });
    }

    // 2. YouTube list parameter: list=...
    if let Some(pos) = raw.find("list=") {
        let after = &raw[pos + 5..];
        let id: String = after.chars().take_while(|c| *c != '&' && *c != '?' && *c != '#' && !c.is_whitespace()).collect();
        if !id.is_empty() {
            return Ok(PlaylistSource::YouTube(id));
        }
    }

    // 3. Direct YouTube playlist ID (e.g. starts with PL, RD, OLAK5uy, VL, or UU)
    if (raw.starts_with("PL") || raw.starts_with("RD") || raw.starts_with("OLAK5uy") || raw.starts_with("VL") || raw.starts_with("UU"))
        && !raw.contains('/')
        && !raw.contains('?')
    {
        return Ok(PlaylistSource::YouTube(raw.to_string()));
    }

    Err("Invalid URL. Please enter a valid YouTube or Spotify playlist link.".to_string())
}

fn extract_playlist_songs_recursive(val: &Value, songs: &mut Vec<Song>) {
    if let Some(arr) = val.as_array() {
        for item in arr {
            extract_playlist_songs_recursive(item, songs);
        }
        return;
    }

    if let Some(obj) = val.as_object() {
        if let Some(r) = obj.get("playlistVideoRenderer") {
            if let Some(song) = parse_video_item(r) {
                if !songs.iter().any(|s: &Song| s.id == song.id) {
                    songs.push(song);
                }
            }
            return;
        }

        if let Some(r) = obj.get("lockupViewModel") {
            if let Some(song) = parse_video_item(r) {
                if !songs.iter().any(|s: &Song| s.id == song.id) {
                    songs.push(song);
                }
            }
            return;
        }

        if let Some(r) = obj.get("videoRenderer").or_else(|| obj.get("compactVideoRenderer")) {
            if let Some(song) = parse_video_item(r) {
                if !songs.iter().any(|s: &Song| s.id == song.id) {
                    songs.push(song);
                }
            }
            return;
        }

        if let Some(r) = obj.get("musicResponsiveListItemRenderer") {
            if let Some(song) = parse_music_responsive_list_item(r) {
                if !songs.iter().any(|s: &Song| s.id == song.id) {
                    songs.push(song);
                }
            }
            return;
        }

        if let Some(r) = obj.get("musicTwoRowItemRenderer") {
            if let Some(song) = parse_music_two_row_item(r) {
                if !songs.iter().any(|s: &Song| s.id == song.id) {
                    songs.push(song);
                }
            }
            return;
        }

        for (_, child) in obj {
            extract_playlist_songs_recursive(child, songs);
        }
    }
}

fn extract_continuation_token(val: &Value) -> Option<String> {
    if let Some(token) = val
        .pointer("/continuationItemViewModel/continuationCommand/innertubeCommand/continuationCommand/token")
        .or_else(|| val.pointer("/continuationItemViewModel/continuationCommand/continuationCommand/token"))
        .or_else(|| val.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token"))
        .and_then(|t| t.as_str())
    {
        return Some(token.to_string());
    }

    if let Some(arr) = val.as_array() {
        for it in arr {
            if let Some(tok) = extract_continuation_token(it) {
                return Some(tok);
            }
        }
    } else if let Some(obj) = val.as_object() {
        for (_, child) in obj {
            if let Some(tok) = extract_continuation_token(child) {
                return Some(tok);
            }
        }
    }

    None
}

pub async fn import_youtube_playlist(playlist_id: &str) -> Result<Playlist, String> {
    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );

    let browse_id = if playlist_id.starts_with("VL") {
        playlist_id.to_string()
    } else {
        format!("VL{}", playlist_id)
    };

    let payload = json!({
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20240101.01.00",
                "hl": "en",
                "gl": "US"
            }
        },
        "browseId": browse_id
    });

    let resp = client
        .post("https://www.youtube.com/youtubei/v1/browse")
        .headers(headers.clone())
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to reach YouTube: {}", e))?;

    let json_data: Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse YouTube playlist response: {}", e))?;

    if let Some(alerts) = json_data.get("alerts").and_then(|a| a.as_array()) {
        for alert in alerts {
            if let Some(text) = alert.pointer("/alertRenderer/text/runs/0/text").and_then(|t| t.as_str()) {
                if text.to_lowercase().contains("does not exist") || text.to_lowercase().contains("private") {
                    return Err(text.to_string());
                }
            }
        }
    }

    let playlist_name = json_data
        .pointer("/metadata/playlistMetadataRenderer/title")
        .or_else(|| json_data.pointer("/header/playlistHeaderRenderer/title/simpleText"))
        .or_else(|| json_data.pointer("/header/playlistHeaderRenderer/title/runs/0/text"))
        .or_else(|| json_data.pointer("/header/pageHeaderRenderer/pageTitle"))
        .and_then(|t| t.as_str())
        .unwrap_or("YouTube Playlist")
        .trim()
        .to_string();

    let mut songs = Vec::new();
    if let Some(contents) = json_data.get("contents") {
        extract_playlist_songs_recursive(contents, &mut songs);
    }

    let mut current_token = extract_continuation_token(&json_data);
    let mut pages = 0;
    while let Some(tok) = current_token.take() {
        pages += 1;
        if pages > 3 || songs.len() >= 300 {
            break;
        }

        let cont_payload = json!({
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": "2.20240101.01.00",
                    "hl": "en",
                    "gl": "US"
                }
            },
            "continuation": tok
        });

        if let Ok(c_resp) = client
            .post("https://www.youtube.com/youtubei/v1/browse")
            .headers(headers.clone())
            .json(&cont_payload)
            .send()
            .await
        {
            if let Ok(c_json) = c_resp.json::<Value>().await {
                if let Some(actions) = c_json.get("onResponseReceivedActions") {
                    extract_playlist_songs_recursive(actions, &mut songs);
                }
                current_token = extract_continuation_token(&c_json);
            }
        }
    }

    if songs.is_empty() {
        return Err("No playable tracks found in this YouTube playlist.".to_string());
    }

    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let pl_id = format!("pl_yt_{}_{}", now, songs.len());

    let playlist = Playlist {
        id: pl_id,
        name: playlist_name,
        created_at: now,
        updated_at: now,
        songs,
        kind: "playlist".to_string(),
        ..Default::default()
    };

    crate::library::add_playlist(playlist)
}

pub async fn import_spotify_playlist(spotify_id: &str, is_album: bool) -> Result<Playlist, String> {
    let client = &HTTP_CLIENT;
    let entity_type = if is_album { "album" } else { "playlist" };
    let embed_url = format!("https://open.spotify.com/embed/{}/{}", entity_type, spotify_id);

    let resp = client
        .get(&embed_url)
        .header(
            USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        )
        .send()
        .await
        .map_err(|e| format!("Failed to reach Spotify embed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Spotify returned status {}", resp.status()));
    }

    let html = resp.text().await.map_err(|e| format!("Failed to read Spotify response: {}", e))?;

    let script_start = html.find("<script id=\"__NEXT_DATA__\"")
        .or_else(|| html.find("<script id='__NEXT_DATA__'"));
    let script_start_idx = script_start.ok_or_else(|| "Could not locate Spotify playlist data in page".to_string())?;

    let tag_close = html[script_start_idx..].find('>').ok_or_else(|| "Malformed Spotify page".to_string())?;
    let content_start = script_start_idx + tag_close + 1;
    let content_end = html[content_start..].find("</script>").ok_or_else(|| "Malformed Spotify script tag".to_string())?;
    let json_text = &html[content_start..content_start + content_end];

    let next_data: Value = serde_json::from_str(json_text)
        .map_err(|e| format!("Failed to parse Spotify metadata: {}", e))?;

    let entity = next_data
        .pointer("/props/pageProps/state/data/entity")
        .or_else(|| next_data.pointer("/props/pageProps/entity"))
        .ok_or_else(|| "Spotify playlist entity not found in response".to_string())?;

    let pl_name = entity
        .get("name")
        .or_else(|| entity.get("title"))
        .and_then(|n| n.as_str())
        .unwrap_or("Spotify Playlist")
        .trim()
        .to_string();

    let track_list = entity
        .get("trackList")
        .or_else(|| entity.pointer("/tracks/items"))
        .and_then(|t| t.as_array())
        .ok_or_else(|| "No tracks found in Spotify playlist".to_string())?;

    if track_list.is_empty() {
        return Err("Spotify playlist contains 0 tracks".to_string());
    }

    let max_tracks = track_list.len().min(100);
    let mut track_queries = Vec::new();
    for i in 0..max_tracks {
        let t = &track_list[i];
        let title = t.get("title").or_else(|| t.get("name")).and_then(|v| v.as_str()).unwrap_or("").trim();
        let subtitle = t.get("subtitle").or_else(|| t.pointer("/artists/0/name")).and_then(|v| v.as_str()).unwrap_or("").trim();
        if !title.is_empty() {
            let q = if subtitle.is_empty() {
                title.to_string()
            } else {
                format!("{} {}", title, subtitle)
            };
            track_queries.push(q);
        }
    }

    if track_queries.is_empty() {
        return Err("Could not extract any valid track titles from Spotify playlist".to_string());
    }

    let mut resolved_songs = Vec::new();
    let chunk_size = 6;
    for chunk in track_queries.chunks(chunk_size) {
        let mut handles = Vec::new();
        for q in chunk {
            let query = q.clone();
            handles.push(tokio::spawn(async move {
                match search_songs(&query).await {
                    Ok(page) => page.songs.into_iter().next(),
                    Err(_) => None,
                }
            }));
        }

        for handle in handles {
            if let Ok(Some(song)) = handle.await {
                if !resolved_songs.iter().any(|s: &Song| s.id == song.id) {
                    resolved_songs.push(song);
                }
            }
        }
    }

    if resolved_songs.is_empty() {
        return Err("Could not match any Spotify tracks to playable audio".to_string());
    }

    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let pl_id = format!("pl_sp_{}_{}", now, resolved_songs.len());

    let playlist = Playlist {
        id: pl_id,
        name: pl_name,
        created_at: now,
        updated_at: now,
        songs: resolved_songs,
        kind: "playlist".to_string(),
        ..Default::default()
    };

    crate::library::add_playlist(playlist)
}

pub async fn import_external_playlist(url: String) -> Result<Playlist, String> {
    let source = parse_playlist_url(&url)?;
    match source {
        PlaylistSource::YouTube(id) => import_youtube_playlist(&id).await,
        PlaylistSource::Spotify { id, is_album } => import_spotify_playlist(&id, is_album).await,
    }
}

// =============================================================================
// Rich YouTube Music Discovery: Search, Artist, Album, Playlist, Curated Moods
// =============================================================================

const YTMUSIC_FILTER_SONGS: &str = "EgWKAQIIAWoMEAMQBBAJEAoQBRAR";
const YTMUSIC_FILTER_ARTISTS: &str = "EgWKAQIgAWoMEAMQBBAJEAoQBRAR";
const YTMUSIC_FILTER_ALBUMS: &str = "EgWKAQIYAWoMEAMQBBAJEAoQBRAR";
const YTMUSIC_FILTER_PLAYLISTS: &str = "EgWKAQIoAWoMEAMQBBAJEAoQBRAR";

fn normalize_playlist_browse_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("VL") {
        trimmed.to_string()
    } else {
        format!("VL{}", trimmed)
    }
}

fn join_runs_text(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    if let Some(s) = v.get("simpleText").and_then(|s| s.as_str()) {
        return s.trim().to_string();
    }
    v.get("runs")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
                .collect::<String>()
                .trim()
                .to_string()
        })
        .unwrap_or_default()
}

fn last_thumb_url(val: Option<&Value>) -> String {
    let raw = val
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.last())
        .and_then(|item| item.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("");
    optimize_thumbnail_url(raw)
}

async fn post_ytmusic(
    endpoint: &str,
    body: Value,
    country_code: Option<&str>,
) -> Result<Value, String> {
    let client = &HTTP_CLIENT;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ),
    );
    headers.insert(
        "Origin",
        HeaderValue::from_static("https://music.youtube.com"),
    );
    headers.insert(
        "Referer",
        HeaderValue::from_static("https://music.youtube.com/"),
    );

    let visitor_id = VISITOR_SESSION
        .read()
        .ok()
        .and_then(|guard| guard.as_ref().map(|s| s.visitor_id.clone()));

    let gl = match country_code {
        Some(c)
            if !c.trim().is_empty()
                && c.to_uppercase() != "GLOBAL"
                && c.to_uppercase() != "AUTO" =>
        {
            c.trim().to_uppercase()
        }
        _ => "US".to_string(),
    };

    let mut client_obj = json!({
        "clientName": "WEB_REMIX",
        "clientVersion": "1.20240101.01.00",
        "hl": "en",
        "gl": gl,
    });
    if let Some(ref vid) = visitor_id {
        client_obj["visitorData"] = json!(vid);
        if let Ok(v_header) = HeaderValue::from_str(vid) {
            headers.insert("X-Goog-Visitor-Id", v_header);
        }
    }

    let mut payload = body;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("context".to_string(), json!({ "client": client_obj }));
    }

    let url = format!("https://music.youtube.com/youtubei/v1/{}", endpoint);
    let resp = client
        .post(&url)
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("YT Music request failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("YT Music returned status {}", resp.status()));
    }

    resp.json::<Value>()
        .await
        .map_err(|e| format!("Failed parsing YT Music response: {}", e))
}

fn parse_responsive_artist(r: &Value) -> Option<ArtistPreview> {
    let browse_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .or_else(|| {
            r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/navigationEndpoint/browseEndpoint/browseId")
        })
        .and_then(|v| v.as_str())?
        .to_string();
    if !browse_id.starts_with("UC") {
        return None;
    }

    let name = join_runs_text(
        r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    if name.is_empty() {
        return None;
    }
    let subtitle = join_runs_text(
        r.pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    let thumb = last_thumb_url(
        r.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails"),
    );

    Some(ArtistPreview {
        browse_id,
        name,
        thumb,
        subtitle,
    })
}

fn parse_responsive_album(r: &Value) -> Option<AlbumPreview> {
    let browse_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())?
        .to_string();
    if !browse_id.starts_with("MPRE") {
        return None;
    }
    let title = join_runs_text(
        r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    if title.is_empty() {
        return None;
    }

    let mut kind = "Album".to_string();
    let mut artist = String::new();
    let mut artist_id: Option<String> = None;
    let mut year = String::new();

    if let Some(runs) = r
        .pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs")
        .and_then(|v| v.as_array())
    {
        for run in runs {
            let txt = run.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            if txt.is_empty() || is_separator_run(txt) {
                continue;
            }
            let lower = txt.to_lowercase();
            if matches!(lower.as_str(), "album" | "single" | "ep") {
                kind = txt.to_string();
            } else if txt.len() == 4 && txt.chars().all(|c| c.is_ascii_digit()) {
                year = txt.to_string();
            } else if let Some(bid) = run
                .pointer("/navigationEndpoint/browseEndpoint/browseId")
                .and_then(|v| v.as_str())
            {
                if bid.starts_with("UC") {
                    if artist.is_empty() {
                        artist = txt.to_string();
                        artist_id = Some(bid.to_string());
                    } else {
                        artist.push_str(", ");
                        artist.push_str(txt);
                    }
                }
            } else if artist.is_empty() {
                artist = txt.to_string();
            }
        }
    }

    let thumb = last_thumb_url(
        r.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails"),
    );
    Some(AlbumPreview {
        browse_id,
        title,
        artist,
        artist_id,
        year,
        thumb,
        kind,
    })
}

fn parse_responsive_playlist(r: &Value) -> Option<PlaylistPreview> {
    let raw_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())?;
    let browse_id = normalize_playlist_browse_id(raw_id);
    if browse_id.is_empty() {
        return None;
    }
    let title = join_runs_text(
        r.pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    if title.is_empty() {
        return None;
    }
    let subtitle = join_runs_text(
        r.pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text"),
    );
    let thumb = last_thumb_url(
        r.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails"),
    );

    Some(PlaylistPreview {
        browse_id,
        title,
        subtitle,
        thumb,
    })
}

fn parse_two_row_artist(r: &Value) -> Option<ArtistPreview> {
    let browse_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())?
        .to_string();
    if !browse_id.starts_with("UC") {
        return None;
    }
    let name = join_runs_text(r.get("title"));
    if name.is_empty() {
        return None;
    }
    let subtitle = join_runs_text(r.get("subtitle"));
    let thumb = last_thumb_url(
        r.pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails"),
    );
    Some(ArtistPreview {
        browse_id,
        name,
        thumb,
        subtitle,
    })
}

fn parse_two_row_album(
    r: &Value,
    default_artist: &str,
    default_artist_id: Option<&str>,
) -> Option<AlbumPreview> {
    let browse_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .and_then(|v| v.as_str())?
        .to_string();
    if !browse_id.starts_with("MPRE") {
        return None;
    }
    let title = join_runs_text(r.get("title"));
    if title.is_empty() {
        return None;
    }
    let mut kind = "Album".to_string();
    let mut year = String::new();
    let mut artist = String::new();
    let mut artist_id: Option<String> = None;

    if let Some(runs) = r.pointer("/subtitle/runs").and_then(|v| v.as_array()) {
        for run in runs {
            let txt = run.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            if txt.is_empty() || is_separator_run(txt) {
                continue;
            }
            let lower = txt.to_lowercase();
            if matches!(lower.as_str(), "album" | "single" | "ep") {
                kind = txt.to_string();
            } else if txt.len() == 4 && txt.chars().all(|c| c.is_ascii_digit()) {
                year = txt.to_string();
            } else if let Some(bid) = run
                .pointer("/navigationEndpoint/browseEndpoint/browseId")
                .and_then(|v| v.as_str())
            {
                if bid.starts_with("UC") {
                    artist = txt.to_string();
                    artist_id = Some(bid.to_string());
                }
            } else if artist.is_empty() {
                artist = txt.to_string();
            }
        }
    }

    if artist.is_empty() {
        artist = default_artist.to_string();
    }
    if artist_id.is_none() {
        artist_id = default_artist_id.map(|s| s.to_string());
    }

    let thumb = last_thumb_url(
        r.pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails"),
    );
    Some(AlbumPreview {
        browse_id,
        title,
        artist,
        artist_id,
        year,
        thumb,
        kind,
    })
}

fn parse_two_row_playlist(r: &Value) -> Option<PlaylistPreview> {
    if r.pointer("/navigationEndpoint/watchEndpoint").is_some()
        || r.pointer("/navigationEndpoint/watchPlaylistEndpoint/videoId").is_some()
    {
        return None;
    }
    let raw_id = r
        .pointer("/navigationEndpoint/browseEndpoint/browseId")
        .or_else(|| r.pointer("/title/runs/0/navigationEndpoint/browseEndpoint/browseId"))
        .and_then(|v| v.as_str())?;
    let browse_id = normalize_playlist_browse_id(raw_id);
    if browse_id.is_empty()
        || browse_id.starts_with("VLUC")
        || browse_id.starts_with("VLMPRE")
        || browse_id.starts_with("VLFEmusic")
    {
        return None;
    }
    let title = join_runs_text(r.get("title"));
    if title.is_empty() {
        return None;
    }
    let subtitle = join_runs_text(r.get("subtitle"));
    let thumb = last_thumb_url(
        r.pointer("/thumbnailRenderer/musicThumbnailRenderer/thumbnail/thumbnails"),
    );
    Some(PlaylistPreview {
        browse_id,
        title,
        subtitle,
        thumb,
    })
}

fn extract_ytm_search_sections(json_data: &Value) -> Vec<&Value> {
    let mut out = Vec::new();
    if let Some(arr) = json_data
        .pointer(
            "/contents/tabbedSearchResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
        )
        .and_then(|v| v.as_array())
    {
        for s in arr {
            out.push(s);
        }
    }
    out
}

fn parse_card_top_result(json_data: &Value) -> Option<TopSearchResult> {
    for section in extract_ytm_search_sections(json_data) {
        if let Some(card) = section.get("musicCardShelfRenderer") {
            let title = join_runs_text(card.get("title"));
            if title.is_empty() {
                continue;
            }
            let subtitle = join_runs_text(card.get("subtitle"));
            let thumb = last_thumb_url(
                card.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails"),
            );

            if let Some(vid) = card
                .pointer("/title/runs/0/navigationEndpoint/watchEndpoint/videoId")
                .or_else(|| card.pointer("/onTap/watchEndpoint/videoId"))
                .and_then(|v| v.as_str())
            {
                let mut artist = String::new();
                let mut artist_id = None;
                let mut album = String::new();
                let mut album_id = None;
                let mut duration = "--:--".to_string();
                if let Some(runs) = card.pointer("/subtitle/runs").and_then(|r| r.as_array()) {
                    let (a, aid, alb, albid, dur) = extract_flex_song_metadata(runs);
                    artist = a;
                    artist_id = aid;
                    album = alb;
                    album_id = albid;
                    if let Some(d) = dur {
                        duration = d;
                    }
                }
                if artist.is_empty() {
                    artist = "Unknown Artist".to_string();
                }
                if album.is_empty() {
                    album = artist.clone();
                }
                let song = Song {
                    id: vid.to_string(),
                    title: title.clone(),
                    artist,
                    album,
                    duration,
                    thumb: thumb.clone(),
                    artist_id,
                    album_id,
                };
                return Some(TopSearchResult {
                    kind: "song".to_string(),
                    id: vid.to_string(),
                    title,
                    subtitle,
                    thumb,
                    song: Some(song),
                });
            }

            if let Some(bid) = card
                .pointer("/title/runs/0/navigationEndpoint/browseEndpoint/browseId")
                .or_else(|| card.pointer("/onTap/browseEndpoint/browseId"))
                .and_then(|v| v.as_str())
            {
                let kind = if bid.starts_with("UC") {
                    "artist"
                } else if bid.starts_with("MPRE") {
                    "album"
                } else {
                    "playlist"
                };
                let id = if kind == "playlist" {
                    normalize_playlist_browse_id(bid)
                } else {
                    bid.to_string()
                };
                return Some(TopSearchResult {
                    kind: kind.to_string(),
                    id,
                    title,
                    subtitle,
                    thumb,
                    song: None,
                });
            }
        }
    }
    None
}

async fn run_ytm_search(query: &str, params: Option<&str>) -> Result<Value, String> {
    let mut body = json!({ "query": query });
    if let Some(p) = params {
        body["params"] = json!(p);
    }
    post_ytmusic("search", body, None).await
}

fn extract_shelf_continuation_token(shelf: &Value) -> Option<String> {
    shelf
        .pointer("/continuations/0/nextContinuationData/continuation")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            shelf
                .get("contents")
                .and_then(|v| v.as_array())
                .and_then(|items| items.iter().rev().find_map(extract_continuation_token))
        })
}

fn collect_shelf_items<T, FParse, FKey>(
    shelf: &Value,
    out: &mut Vec<T>,
    cont: &mut Option<String>,
    parser: &FParse,
    key_fn: &FKey,
) where
    FParse: Fn(&Value) -> Option<T>,
    FKey: Fn(&T) -> &str,
{
    if let Some(items) = shelf.get("contents").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(r) = item.get("musicResponsiveListItemRenderer") {
                if let Some(parsed) = parser(r) {
                    let key = key_fn(&parsed);
                    if !out.iter().any(|existing| key_fn(existing) == key) {
                        out.push(parsed);
                    }
                }
            }
        }
    }
    if cont.is_none() {
        *cont = extract_shelf_continuation_token(shelf);
    }
}

fn parse_filtered_search_sections<T, FParse, FKey>(
    json_data: &Value,
    parser: FParse,
    key_fn: FKey,
) -> (Vec<T>, Option<String>)
where
    FParse: Fn(&Value) -> Option<T>,
    FKey: Fn(&T) -> &str,
{
    let mut items = Vec::new();
    let mut cont = None;
    for section in extract_ytm_search_sections(json_data) {
        if let Some(shelf) = section.get("musicShelfRenderer") {
            collect_shelf_items(shelf, &mut items, &mut cont, &parser, &key_fn);
        }
    }
    (items, cont)
}

fn parse_filtered_songs_response(json_data: &Value) -> (Vec<Song>, Option<String>) {
    parse_filtered_search_sections(json_data, parse_music_responsive_list_item, |s: &Song| {
        s.id.as_str()
    })
}

pub async fn search_music_rich(query: &str, scope: &str) -> Result<RichSearchResult, String> {
    let clean_query = query.trim();
    let scope_norm = match scope.trim().to_lowercase().as_str() {
        "songs" | "artists" | "albums" | "playlists" => scope.trim().to_lowercase(),
        _ => "all".to_string(),
    };

    if clean_query.is_empty() {
        return Ok(RichSearchResult {
            scope: scope_norm,
            ..Default::default()
        });
    }

    let cache_key = format!("{}::{}", scope_norm, clean_query.to_lowercase());
    if let Ok(guard) = SEARCH_RICH_CACHE.read() {
        if let Some((cached, ts)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(15 * 60) {
                return Ok(cached.clone());
            }
        }
    }

    let mut out = RichSearchResult {
        scope: scope_norm.clone(),
        ..Default::default()
    };

    match scope_norm.as_str() {
        "songs" => {
            if let Ok(j) = run_ytm_search(clean_query, Some(YTMUSIC_FILTER_SONGS)).await {
                let (songs, cont) = parse_filtered_songs_response(&j);
                out.songs = songs;
                out.songs_continuation = cont;
            }
        }
        "artists" => {
            if let Ok(j) = run_ytm_search(clean_query, Some(YTMUSIC_FILTER_ARTISTS)).await {
                let (artists, cont) =
                    parse_filtered_search_sections(&j, parse_responsive_artist, |a: &ArtistPreview| {
                        a.browse_id.as_str()
                    });
                out.artists = artists;
                out.artists_continuation = cont;
            }
        }
        "albums" => {
            if let Ok(j) = run_ytm_search(clean_query, Some(YTMUSIC_FILTER_ALBUMS)).await {
                let (albums, cont) =
                    parse_filtered_search_sections(&j, parse_responsive_album, |a: &AlbumPreview| {
                        a.browse_id.as_str()
                    });
                out.albums = albums;
                out.albums_continuation = cont;
            }
        }
        "playlists" => {
            if let Ok(j) = run_ytm_search(clean_query, Some(YTMUSIC_FILTER_PLAYLISTS)).await {
                let (playlists, cont) = parse_filtered_search_sections(
                    &j,
                    parse_responsive_playlist,
                    |p: &PlaylistPreview| p.browse_id.as_str(),
                );
                out.playlists = playlists;
                out.playlists_continuation = cont;
            }
        }
        _ => {
            let (top_res, songs_res, artists_res, albums_res, playlists_res) = tokio::join!(
                run_ytm_search(clean_query, None),
                run_ytm_search(clean_query, Some(YTMUSIC_FILTER_SONGS)),
                run_ytm_search(clean_query, Some(YTMUSIC_FILTER_ARTISTS)),
                run_ytm_search(clean_query, Some(YTMUSIC_FILTER_ALBUMS)),
                run_ytm_search(clean_query, Some(YTMUSIC_FILTER_PLAYLISTS)),
            );

            if let Ok(j) = top_res {
                out.top_result = parse_card_top_result(&j);
            }
            if let Ok(j) = songs_res {
                let (songs, cont) = parse_filtered_songs_response(&j);
                out.songs = songs;
                out.songs_continuation = cont;
            }
            if let Ok(j) = artists_res {
                let (mut artists, cont) =
                    parse_filtered_search_sections(&j, parse_responsive_artist, |a: &ArtistPreview| {
                        a.browse_id.as_str()
                    });
                artists.truncate(12);
                out.artists = artists;
                out.artists_continuation = cont;
            }
            if let Ok(j) = albums_res {
                let (mut albums, cont) =
                    parse_filtered_search_sections(&j, parse_responsive_album, |a: &AlbumPreview| {
                        a.browse_id.as_str()
                    });
                albums.truncate(12);
                out.albums = albums;
                out.albums_continuation = cont;
            }
            if let Ok(j) = playlists_res {
                let (mut playlists, cont) = parse_filtered_search_sections(
                    &j,
                    parse_responsive_playlist,
                    |p: &PlaylistPreview| p.browse_id.as_str(),
                );
                playlists.truncate(12);
                out.playlists = playlists;
                out.playlists_continuation = cont;
            }
        }
    }

    if out.songs.is_empty()
        && out.artists.is_empty()
        && out.albums.is_empty()
        && out.playlists.is_empty()
        && out.top_result.is_none()
        && (scope_norm == "all" || scope_norm == "songs")
    {
        if let Ok(fallback) = search_songs(clean_query).await {
            out.songs = fallback.songs;
        }
    }

    if let Ok(mut guard) = SEARCH_RICH_CACHE.write() {
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(cache_key, (out.clone(), Instant::now()));
    }

    Ok(out)
}

pub async fn search_music_rich_songs_more(continuation: &str) -> Result<SearchPage, String> {
    let more = search_music_rich_scope_more(continuation, "songs").await?;
    Ok(SearchPage {
        songs: more.songs,
        continuation_token: more.songs_continuation,
    })
}

pub async fn search_music_rich_scope_more(
    continuation: &str,
    scope: &str,
) -> Result<RichSearchResult, String> {
    let token = continuation.trim();
    let scope_norm = match scope.trim().to_lowercase().as_str() {
        "artists" | "albums" | "playlists" => scope.trim().to_lowercase(),
        _ => "songs".to_string(),
    };

    let mut out = RichSearchResult {
        scope: scope_norm.clone(),
        ..Default::default()
    };

    if token.is_empty() {
        return Ok(out);
    }

    let j = post_ytmusic("search", json!({ "continuation": token }), None).await?;
    let Some(shelf) = j.pointer("/continuationContents/musicShelfContinuation") else {
        return Ok(out);
    };

    let mut next_tok = None;
    match scope_norm.as_str() {
        "artists" => {
            collect_shelf_items(
                shelf,
                &mut out.artists,
                &mut next_tok,
                &parse_responsive_artist,
                &|a: &ArtistPreview| a.browse_id.as_str(),
            );
            out.artists_continuation = next_tok;
        }
        "albums" => {
            collect_shelf_items(
                shelf,
                &mut out.albums,
                &mut next_tok,
                &parse_responsive_album,
                &|a: &AlbumPreview| a.browse_id.as_str(),
            );
            out.albums_continuation = next_tok;
        }
        "playlists" => {
            collect_shelf_items(
                shelf,
                &mut out.playlists,
                &mut next_tok,
                &parse_responsive_playlist,
                &|p: &PlaylistPreview| p.browse_id.as_str(),
            );
            out.playlists_continuation = next_tok;
        }
        _ => {
            collect_shelf_items(
                shelf,
                &mut out.songs,
                &mut next_tok,
                &parse_music_responsive_list_item,
                &|s: &Song| s.id.as_str(),
            );
            out.songs_continuation = next_tok;
        }
    }

    Ok(out)
}

pub async fn resolve_artist_by_name(name: &str) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("Empty artist name".to_string());
    }
    let primary = clean
        .split([',', '&'])
        .next()
        .unwrap_or(clean)
        .split(" feat.")
        .next()
        .unwrap_or(clean)
        .split(" ft.")
        .next()
        .unwrap_or(clean)
        .trim();

    let res = search_music_rich(primary, "artists").await?;
    res.artists
        .into_iter()
        .next()
        .map(|a| a.browse_id)
        .ok_or_else(|| format!("Artist not found for '{}'", clean))
}

pub async fn resolve_album_by_name(album: &str, artist: Option<&str>) -> Result<String, String> {
    let clean_album = album.trim();
    if clean_album.is_empty() {
        return Err("Empty album name".to_string());
    }
    let query = match artist.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(a) if a.to_lowercase() != clean_album.to_lowercase() => {
            format!("{} {}", clean_album, a)
        }
        _ => clean_album.to_string(),
    };
    let res = search_music_rich(&query, "albums").await?;
    res.albums
        .into_iter()
        .next()
        .map(|a| a.browse_id)
        .ok_or_else(|| format!("Album not found for '{}'", clean_album))
}

pub async fn browse_artist(browse_id: &str) -> Result<ArtistDetail, String> {
    let id = browse_id.trim();
    if id.is_empty() {
        return Err("Artist browseId is empty".to_string());
    }

    if let Ok(guard) = ARTIST_CACHE.read() {
        if let Some((cached, ts)) = guard.get(id) {
            if ts.elapsed() < Duration::from_secs(15 * 60) {
                return Ok(cached.clone());
            }
        }
    }

    let j = post_ytmusic("browse", json!({ "browseId": id }), None).await?;

    let header = j
        .pointer("/header/musicImmersiveHeaderRenderer")
        .or_else(|| j.pointer("/header/musicVisualHeaderRenderer"))
        .or_else(|| j.pointer("/header/musicDetailHeaderRenderer"));

    let mut detail = ArtistDetail {
        browse_id: id.to_string(),
        ..Default::default()
    };

    if let Some(h) = header {
        detail.name = join_runs_text(h.get("title"));
        detail.description = join_runs_text(h.get("description"));
        detail.monthly_listeners = join_runs_text(h.get("monthlyListenerCount"));
        detail.subscribers = join_runs_text(
            h.pointer("/subscriptionButton/subscribeButtonRenderer/subscriberCountText"),
        );
        detail.thumb = last_thumb_url(
            h.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                .or_else(|| {
                    h.pointer("/foregroundThumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                }),
        );
    }

    let sections = j
        .pointer(
            "/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
        )
        .and_then(|v| v.as_array());

    if let Some(secs) = sections {
        for sec in secs {
            if let Some(shelf) = sec.get("musicShelfRenderer") {
                if let Some(items) = shelf.get("contents").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(r) = item.get("musicResponsiveListItemRenderer") {
                            if let Some(mut s) = parse_music_responsive_list_item(r) {
                                if s.artist.is_empty() || s.artist == "Unknown Artist" {
                                    s.artist = detail.name.clone();
                                }
                                if s.artist_id.is_none() {
                                    s.artist_id = Some(detail.browse_id.clone());
                                }
                                if !detail.top_songs.iter().any(|x| x.id == s.id) {
                                    detail.top_songs.push(s);
                                }
                            }
                        }
                    }
                }
                if detail.top_songs_browse_id.is_none() {
                    if let Some(bid) = shelf
                        .pointer("/bottomEndpoint/browseEndpoint/browseId")
                        .and_then(|v| v.as_str())
                    {
                        detail.top_songs_browse_id = Some(normalize_playlist_browse_id(bid));
                    }
                }
            } else if let Some(carousel) = sec.get("musicCarouselShelfRenderer") {
                let heading = join_runs_text(
                    carousel.pointer("/header/musicCarouselShelfBasicHeaderRenderer/title"),
                )
                .to_lowercase();
                let items = carousel
                    .get("contents")
                    .and_then(|v| v.as_array())
                    .map(|v| v.as_slice())
                    .unwrap_or(&[]);

                for item in items {
                    let Some(r) = item.get("musicTwoRowItemRenderer") else {
                        continue;
                    };
                    let item_bid = r
                        .pointer("/navigationEndpoint/browseEndpoint/browseId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");

                    if heading.contains("single") || heading.contains("ep") {
                        if let Some(mut alb) =
                            parse_two_row_album(r, &detail.name, Some(&detail.browse_id))
                        {
                            if alb.kind == "Album" {
                                alb.kind = "Single".to_string();
                            }
                            if !detail.singles.iter().any(|x| x.browse_id == alb.browse_id) {
                                detail.singles.push(alb);
                            }
                        }
                    } else if heading.contains("album") || item_bid.starts_with("MPRE") {
                        if let Some(alb) =
                            parse_two_row_album(r, &detail.name, Some(&detail.browse_id))
                        {
                            let is_single =
                                matches!(alb.kind.to_lowercase().as_str(), "single" | "ep");
                            if is_single {
                                if !detail.singles.iter().any(|x| x.browse_id == alb.browse_id) {
                                    detail.singles.push(alb);
                                }
                            } else if !detail.albums.iter().any(|x| x.browse_id == alb.browse_id) {
                                detail.albums.push(alb);
                            }
                        }
                    } else if heading.contains("similar")
                        || heading.contains("fans")
                        || item_bid.starts_with("UC")
                    {
                        if let Some(art) = parse_two_row_artist(r) {
                            if !detail
                                .similar_artists
                                .iter()
                                .any(|x| x.browse_id == art.browse_id)
                            {
                                detail.similar_artists.push(art);
                            }
                        }
                    } else if let Some(pl) = parse_two_row_playlist(r) {
                        if !detail.featured_on.iter().any(|x| x.browse_id == pl.browse_id) {
                            detail.featured_on.push(pl);
                        }
                    }
                }
            } else if let Some(desc_shelf) = sec.get("musicDescriptionShelfRenderer") {
                if detail.description.is_empty() {
                    detail.description = join_runs_text(desc_shelf.get("description"));
                }
            }
        }
    }

    if detail.name.is_empty() {
        return Err("Failed to parse artist details".to_string());
    }

    if let Ok(mut guard) = ARTIST_CACHE.write() {
        if guard.len() >= 48 {
            guard.clear();
        }
        guard.insert(id.to_string(), (detail.clone(), Instant::now()));
    }

    Ok(detail)
}

pub async fn browse_album(browse_id: &str) -> Result<AlbumDetail, String> {
    let id = browse_id.trim();
    if id.is_empty() {
        return Err("Album browseId is empty".to_string());
    }

    if let Ok(guard) = ALBUM_CACHE.read() {
        if let Some((cached, ts)) = guard.get(id) {
            if ts.elapsed() < Duration::from_secs(15 * 60) {
                return Ok(cached.clone());
            }
        }
    }

    let j = post_ytmusic("browse", json!({ "browseId": id }), None).await?;

    let mut detail = AlbumDetail {
        browse_id: id.to_string(),
        kind: "Album".to_string(),
        ..Default::default()
    };

    let header = j
        .pointer("/contents/twoColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicResponsiveHeaderRenderer")
        .or_else(|| j.pointer("/header/musicDetailHeaderRenderer"))
        .or_else(|| j.pointer("/header/musicResponsiveHeaderRenderer"));

    if let Some(h) = header {
        detail.title = join_runs_text(h.get("title"));
        detail.thumb = last_thumb_url(
            h.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                .or_else(|| h.pointer("/thumbnail/croppedSquareThumbnailRenderer/thumbnail/thumbnails")),
        );
        detail.description =
            join_runs_text(h.pointer("/description/musicDescriptionShelfRenderer/description"));
        if detail.description.is_empty() {
            detail.description = join_runs_text(h.get("description"));
        }

        if let Some(runs) = h.pointer("/subtitle/runs").and_then(|v| v.as_array()) {
            for r in runs {
                let txt = r.get("text").and_then(|t| t.as_str()).unwrap_or("").trim();
                if txt.is_empty() || is_separator_run(txt) {
                    continue;
                }
                if matches!(txt.to_lowercase().as_str(), "album" | "single" | "ep") {
                    detail.kind = txt.to_string();
                } else if txt.len() == 4 && txt.chars().all(|c| c.is_ascii_digit()) {
                    detail.year = txt.to_string();
                }
            }
        }

        if let Some(runs) = h
            .pointer("/straplineTextOne/runs")
            .or_else(|| h.pointer("/subtitle/runs"))
            .and_then(|v| v.as_array())
        {
            for r in runs {
                let txt = r.get("text").and_then(|t| t.as_str()).unwrap_or("").trim();
                if txt.is_empty() || is_separator_run(txt) || is_media_type_label(txt) {
                    continue;
                }
                if txt.len() == 4 && txt.chars().all(|c| c.is_ascii_digit()) {
                    continue;
                }
                if let Some(bid) = r
                    .pointer("/navigationEndpoint/browseEndpoint/browseId")
                    .and_then(|v| v.as_str())
                {
                    if bid.starts_with("UC") {
                        detail.artist = if detail.artist.is_empty() {
                            txt.to_string()
                        } else {
                            format!("{}, {}", detail.artist, txt)
                        };
                        if detail.artist_id.is_none() {
                            detail.artist_id = Some(bid.to_string());
                        }
                    }
                } else if detail.artist.is_empty() {
                    detail.artist = txt.to_string();
                }
            }
        }

        let sec_sub = join_runs_text(h.get("secondSubtitle"));
        if !sec_sub.is_empty() {
            let parts: Vec<&str> = sec_sub.split(['•', '·']).map(|p| p.trim()).collect();
            if let Some(first) = parts.first() {
                detail.track_count_text = (*first).to_string();
            }
            if let Some(second) = parts.get(1) {
                detail.duration_text = (*second).to_string();
            }
        }
    }

    let sec_contents = j
        .pointer("/contents/twoColumnBrowseResultsRenderer/secondaryContents/sectionListRenderer/contents")
        .or_else(|| j.pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents"))
        .and_then(|v| v.as_array());

    if let Some(secs) = sec_contents {
        for sec in secs {
            if let Some(shelf) = sec.get("musicShelfRenderer") {
                if let Some(items) = shelf.get("contents").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(r) = item.get("musicResponsiveListItemRenderer") {
                            if let Some(mut s) = parse_music_responsive_list_item(r) {
                                if s.thumb.is_empty() {
                                    s.thumb = detail.thumb.clone();
                                }
                                if s.album.is_empty() || s.album == s.artist {
                                    s.album = detail.title.clone();
                                }
                                if s.album_id.is_none() {
                                    s.album_id = Some(detail.browse_id.clone());
                                }
                                if (s.artist.is_empty() || s.artist == "Unknown Artist")
                                    && !detail.artist.is_empty()
                                {
                                    s.artist = detail.artist.clone();
                                }
                                if s.artist_id.is_none() {
                                    s.artist_id = detail.artist_id.clone();
                                }
                                detail.tracks.push(s);
                            }
                        }
                    }
                }
            } else if let Some(carousel) = sec.get("musicCarouselShelfRenderer") {
                if let Some(items) = carousel.get("contents").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(r) = item.get("musicTwoRowItemRenderer") {
                            if let Some(alb) = parse_two_row_album(
                                r,
                                &detail.artist,
                                detail.artist_id.as_deref(),
                            ) {
                                if alb.browse_id != detail.browse_id
                                    && !detail
                                        .other_versions
                                        .iter()
                                        .any(|x| x.browse_id == alb.browse_id)
                                {
                                    detail.other_versions.push(alb);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if detail.title.is_empty() && detail.tracks.is_empty() {
        return Err("Failed to parse album details".to_string());
    }

    if let Ok(mut guard) = ALBUM_CACHE.write() {
        if guard.len() >= 48 {
            guard.clear();
        }
        guard.insert(id.to_string(), (detail.clone(), Instant::now()));
    }

    Ok(detail)
}

pub async fn browse_playlist(browse_id: &str) -> Result<PlaylistDetail, String> {
    let norm_id = normalize_playlist_browse_id(browse_id);
    if norm_id.is_empty() {
        return Err("Playlist browseId is empty".to_string());
    }

    if let Ok(guard) = PLAYLIST_BROWSE_CACHE.read() {
        if let Some((cached, ts)) = guard.get(&norm_id) {
            if ts.elapsed() < Duration::from_secs(15 * 60) {
                return Ok(cached.clone());
            }
        }
    }

    let j = post_ytmusic("browse", json!({ "browseId": norm_id }), None).await?;

    let mut detail = PlaylistDetail {
        browse_id: norm_id.clone(),
        ..Default::default()
    };

    let header = j
        .pointer("/contents/twoColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicResponsiveHeaderRenderer")
        .or_else(|| j.pointer("/contents/twoColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents/0/musicEditablePlaylistDetailHeaderRenderer/header/musicResponsiveHeaderRenderer"))
        .or_else(|| j.pointer("/header/musicDetailHeaderRenderer"))
        .or_else(|| j.pointer("/header/musicResponsiveHeaderRenderer"));

    if let Some(h) = header {
        detail.title = join_runs_text(h.get("title"));
        detail.subtitle = join_runs_text(h.get("subtitle"));
        detail.author = join_runs_text(h.get("straplineTextOne"));
        detail.description =
            join_runs_text(h.pointer("/description/musicDescriptionShelfRenderer/description"));
        if detail.description.is_empty() {
            detail.description = join_runs_text(h.get("description"));
        }
        detail.thumb = last_thumb_url(
            h.pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                .or_else(|| h.pointer("/thumbnail/croppedSquareThumbnailRenderer/thumbnail/thumbnails")),
        );
        let second_sub = join_runs_text(h.get("secondSubtitle"));
        if !second_sub.is_empty() {
            if detail.subtitle.is_empty() {
                detail.subtitle = second_sub;
            } else {
                detail.subtitle = format!("{} • {}", detail.subtitle, second_sub);
            }
        }
    }

    let sec_contents = j
        .pointer("/contents/twoColumnBrowseResultsRenderer/secondaryContents/sectionListRenderer/contents")
        .or_else(|| j.pointer("/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents"))
        .and_then(|v| v.as_array());

    let mut next_cont: Option<String> = None;

    if let Some(secs) = sec_contents {
        for sec in secs {
            let shelf = sec
                .get("musicPlaylistShelfRenderer")
                .or_else(|| sec.get("musicShelfRenderer"));
            if let Some(s) = shelf {
                if let Some(items) = s.get("contents").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(r) = item.get("musicResponsiveListItemRenderer") {
                            if let Some(song) = parse_music_responsive_list_item(r) {
                                if !detail.tracks.iter().any(|x| x.id == song.id) {
                                    detail.tracks.push(song);
                                }
                            }
                        } else if let Some(tok) = item
                            .pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token")
                            .and_then(|v| v.as_str())
                        {
                            next_cont = Some(tok.to_string());
                        }
                    }
                }
                if next_cont.is_none() {
                    next_cont = s
                        .pointer("/continuations/0/nextContinuationData/continuation")
                        .and_then(|v| v.as_str())
                        .map(|t| t.to_string());
                }
            }
        }
    }

    let mut remaining_cont: Option<String> = None;
    if let Some(mut tok) = next_cont {
        if let Ok(page) = browse_playlist_more(&tok).await {
            for song in page.songs {
                if !detail.tracks.iter().any(|x| x.id == song.id) {
                    detail.tracks.push(song);
                }
            }
            tok = page.continuation_token.unwrap_or_default();
        } else {
            tok.clear();
        }
        if !tok.is_empty() {
            remaining_cont = Some(tok);
        }
    }
    detail.continuation_token = remaining_cont;

    if detail.title.is_empty() && !detail.tracks.is_empty() {
        detail.title = "Curated Playlist".to_string();
    }
    if detail.thumb.is_empty() {
        if let Some(first) = detail.tracks.first() {
            detail.thumb = first.thumb.clone();
        }
    }

    if detail.tracks.is_empty() {
        return Err("No playable tracks found in playlist".to_string());
    }

    if let Ok(mut guard) = PLAYLIST_BROWSE_CACHE.write() {
        if guard.len() >= 48 {
            guard.clear();
        }
        guard.insert(norm_id, (detail.clone(), Instant::now()));
    }

    Ok(detail)
}

pub async fn browse_playlist_more(continuation_token: &str) -> Result<SearchPage, String> {
    let tok = continuation_token.trim();
    if tok.is_empty() {
        return Ok(SearchPage {
            songs: Vec::new(),
            continuation_token: None,
        });
    }

    let cj = post_ytmusic("browse", json!({ "continuation": tok }), None).await?;
    let mut songs = Vec::new();
    let mut next_tok: Option<String> = None;

    let items = cj
        .pointer("/onResponseReceivedActions/0/appendContinuationItemsAction/continuationItems")
        .or_else(|| cj.pointer("/continuationContents/musicPlaylistShelfContinuation/contents"))
        .and_then(|v| v.as_array());

    if let Some(items) = items {
        for item in items {
            if let Some(r) = item.get("musicResponsiveListItemRenderer") {
                if let Some(song) = parse_music_responsive_list_item(r) {
                    if !songs.iter().any(|x: &Song| x.id == song.id) {
                        songs.push(song);
                    }
                }
            } else if next_tok.is_none() {
                if let Some(t) = extract_continuation_token(item) {
                    next_tok = Some(t);
                }
            }
        }
    }

    if next_tok.is_none() {
        next_tok = cj
            .pointer("/continuationContents/musicPlaylistShelfContinuation/continuations/0/nextContinuationData/continuation")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
    }

    Ok(SearchPage {
        songs,
        continuation_token: next_tok,
    })
}

fn color_int_to_hex(color_val: i64) -> Option<String> {
    let rgb = (color_val as u32) & 0x00FF_FFFF;
    if rgb == 0 {
        return None;
    }
    Some(format!("#{:06X}", rgb))
}

fn extract_curated_shelves_from_sections(sections: &[Value]) -> Vec<CuratedPlaylistsShelf> {
    let mut shelves = Vec::new();
    for sec in sections {
        if let Some(carousel) = sec.get("musicCarouselShelfRenderer") {
            let title = join_runs_text(
                carousel.pointer("/header/musicCarouselShelfBasicHeaderRenderer/title"),
            );
            let mut playlists = Vec::new();
            if let Some(items) = carousel.get("contents").and_then(|v| v.as_array()) {
                for item in items {
                    if let Some(r) = item.get("musicTwoRowItemRenderer") {
                        if let Some(pl) = parse_two_row_playlist(r) {
                            if !playlists
                                .iter()
                                .any(|x: &PlaylistPreview| x.browse_id == pl.browse_id)
                            {
                                playlists.push(pl);
                            }
                        }
                    }
                }
            }
            if !playlists.is_empty() {
                shelves.push(CuratedPlaylistsShelf {
                    title: if title.is_empty() {
                        "Featured Playlists".to_string()
                    } else {
                        title
                    },
                    playlists,
                });
            }
        } else if let Some(grid) = sec.get("gridRenderer") {
            let title = join_runs_text(grid.pointer("/header/gridHeaderRenderer/title"));
            let mut playlists = Vec::new();
            if let Some(items) = grid.get("items").and_then(|v| v.as_array()) {
                for item in items {
                    if let Some(r) = item.get("musicTwoRowItemRenderer") {
                        if let Some(pl) = parse_two_row_playlist(r) {
                            if !playlists
                                .iter()
                                .any(|x: &PlaylistPreview| x.browse_id == pl.browse_id)
                            {
                                playlists.push(pl);
                            }
                        }
                    }
                }
            }
            if !playlists.is_empty() {
                shelves.push(CuratedPlaylistsShelf {
                    title: if title.is_empty() {
                        "Curated Playlists".to_string()
                    } else {
                        title
                    },
                    playlists,
                });
            }
        }
    }
    shelves
}

pub async fn get_curated_playlists(
    country_code: Option<&str>,
    params: Option<&str>,
) -> Result<CuratedPlaylistsPage, String> {
    let clean_params = params.unwrap_or("").trim().to_string();
    let gl_key = country_code.unwrap_or("US").trim().to_uppercase();
    let cache_key = format!("{}::{}", gl_key, clean_params);

    if let Ok(guard) = CURATED_PLAYLISTS_CACHE.read() {
        if let Some((cached, ts)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(20 * 60) {
                return Ok(cached.clone());
            }
        }
    }

    let (moods, featured_shelves) = {
        let explore_res =
            post_ytmusic("browse", json!({ "browseId": "FEmusic_explore" }), country_code)
                .await?;
        let mut parsed_moods: Vec<MoodCategory> = Vec::new();
        let sections = explore_res
            .pointer(
                "/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
            )
            .and_then(|v| v.as_array())
            .map(|v| v.as_slice())
            .unwrap_or(&[]);

        for sec in sections {
            if let Some(items) = sec
                .pointer("/musicCarouselShelfRenderer/contents")
                .and_then(|v| v.as_array())
            {
                for item in items {
                    if let Some(btn) = item.get("musicNavigationButtonRenderer") {
                        if btn
                            .pointer("/clickCommand/browseEndpoint/browseId")
                            .and_then(|v| v.as_str())
                            == Some("FEmusic_moods_and_genres_category")
                        {
                            let title = join_runs_text(btn.get("buttonText"));
                            let p = btn
                                .pointer("/clickCommand/browseEndpoint/params")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let color_hex = btn
                                .pointer("/solid/leftStripeColor")
                                .and_then(|v| v.as_i64())
                                .and_then(color_int_to_hex);
                            if !title.is_empty()
                                && !p.is_empty()
                                && !parsed_moods.iter().any(|m| m.params == p)
                            {
                                parsed_moods.push(MoodCategory {
                                    title,
                                    params: p,
                                    color_hex,
                                });
                            }
                        }
                    }
                }
            }
        }
        let f_shelves = extract_curated_shelves_from_sections(sections);
        (parsed_moods, f_shelves)
    };

    let (selected_title, selected_params, shelves) = if !clean_params.is_empty() {
        let cat_json = post_ytmusic(
            "browse",
            json!({
                "browseId": "FEmusic_moods_and_genres_category",
                "params": clean_params
            }),
            country_code,
        )
        .await?;

        let sel_title = join_runs_text(cat_json.pointer("/header/musicHeaderRenderer/title"));
        let cat_secs = cat_json
            .pointer(
                "/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
            )
            .and_then(|v| v.as_array())
            .map(|v| v.as_slice())
            .unwrap_or(&[]);
        let cat_shelves = extract_curated_shelves_from_sections(cat_secs);
        let fallback_title = moods
            .iter()
            .find(|m| m.params == clean_params)
            .map(|m| m.title.clone())
            .unwrap_or_else(|| "Curated".to_string());
        (
            if sel_title.is_empty() {
                fallback_title
            } else {
                sel_title
            },
            clean_params,
            cat_shelves,
        )
    } else if !moods.is_empty() {
        // Pick rich curated mood categories for default "Featured" view (e.g. Feel good & Chill)
        let primary = moods
            .iter()
            .find(|m| m.title.eq_ignore_ascii_case("Feel good"))
            .or_else(|| moods.iter().find(|m| m.title.eq_ignore_ascii_case("Chill")))
            .unwrap_or(&moods[0]);
        let secondary = moods
            .iter()
            .find(|m| m.params != primary.params && (m.title.eq_ignore_ascii_case("Chill") || m.title.eq_ignore_ascii_case("Focus") || m.title.eq_ignore_ascii_case("Party")));

        let (res1, res2) = match secondary {
            Some(sec) => {
                let (a, b) = tokio::join!(
                    post_ytmusic("browse", json!({ "browseId": "FEmusic_moods_and_genres_category", "params": primary.params }), country_code),
                    post_ytmusic("browse", json!({ "browseId": "FEmusic_moods_and_genres_category", "params": sec.params }), country_code),
                );
                (a, Some(b))
            }
            None => {
                let a = post_ytmusic("browse", json!({ "browseId": "FEmusic_moods_and_genres_category", "params": primary.params }), country_code).await;
                (a, None)
            }
        };

        let mut combined_shelves: Vec<CuratedPlaylistsShelf> = Vec::new();
        for maybe_json in [Some(res1), res2].into_iter().flatten() {
            if let Ok(cat_json) = maybe_json {
                let cat_secs = cat_json
                    .pointer(
                        "/contents/singleColumnBrowseResultsRenderer/tabs/0/tabRenderer/content/sectionListRenderer/contents",
                    )
                    .and_then(|v| v.as_array())
                    .map(|v| v.as_slice())
                    .unwrap_or(&[]);
                for s in extract_curated_shelves_from_sections(cat_secs).into_iter().take(4) {
                    if !combined_shelves.iter().any(|x| x.title == s.title) {
                        combined_shelves.push(s);
                    }
                }
            }
        }
        if combined_shelves.is_empty() {
            combined_shelves = featured_shelves;
        }
        ("Featured".to_string(), String::new(), combined_shelves)
    } else if !featured_shelves.is_empty() {
        ("Featured".to_string(), String::new(), featured_shelves)
    } else {
        ("Featured".to_string(), String::new(), Vec::new())
    };

    let page = CuratedPlaylistsPage {
        selected_title,
        selected_params,
        moods,
        shelves,
    };

    if let Ok(mut guard) = CURATED_PLAYLISTS_CACHE.write() {
        if guard.len() >= 32 {
            guard.clear();
        }
        guard.insert(cache_key, (page.clone(), Instant::now()));
    }

    Ok(page)
}

#[cfg(test)]
mod discovery_tests {
    use super::*;

    #[test]
    fn test_extract_flex_song_metadata_parses_artist_album_and_duration() {
        let flex_runs = json!([
            {
                "text": "The Weeknd",
                "navigationEndpoint": {
                    "browseEndpoint": {
                        "browseId": "UC0WP5P-ufpRfjbN6OWwLB4A",
                        "browseEndpointContextSupportedConfigs": {
                            "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ARTIST" }
                        }
                    }
                }
            },
            { "text": " • " },
            {
                "text": "After Hours",
                "navigationEndpoint": {
                    "browseEndpoint": {
                        "browseId": "MPREb_y2G4v8J9v7Q",
                        "browseEndpointContextSupportedConfigs": {
                            "browseEndpointContextMusicConfig": { "pageType": "MUSIC_PAGE_TYPE_ALBUM" }
                        }
                    }
                }
            },
            { "text": " • " },
            { "text": "3:20" }
        ]);
        let (artist, artist_id, album, album_id, duration) =
            extract_flex_song_metadata(flex_runs.as_array().unwrap());
        assert_eq!(artist, "The Weeknd");
        assert_eq!(artist_id.as_deref(), Some("UC0WP5P-ufpRfjbN6OWwLB4A"));
        assert_eq!(album, "After Hours");
        assert_eq!(album_id.as_deref(), Some("MPREb_y2G4v8J9v7Q"));
        assert_eq!(duration.as_deref(), Some("3:20"));
    }

    #[test]
    fn test_normalize_playlist_browse_id() {
        assert_eq!(normalize_playlist_browse_id("RDCLAK5uy_abc"), "VLRDCLAK5uy_abc");
        assert_eq!(normalize_playlist_browse_id("VLRDCLAK5uy_abc"), "VLRDCLAK5uy_abc");
        assert_eq!(normalize_playlist_browse_id("  PL123 "), "VLPL123");
    }

    #[test]
    fn test_heatmap_extraction_picks_sustained_climax_over_intro() {
        let next_payload = json!({
            "frameworkUpdates": {
                "entityBatchUpdate": {
                    "mutations": [
                        {
                            "payload": {
                                "macroMarkersListEntity": {
                                    "markersList": {
                                        "markers": [
                                            { "startMillis": "0", "durationMillis": "3000", "intensityScoreNormalized": 0.99 },
                                            { "startMillis": "30000", "durationMillis": "4000", "intensityScoreNormalized": 0.3 },
                                            { "startMillis": "70000", "durationMillis": "4000", "intensityScoreNormalized": 0.91 },
                                            { "startMillis": "74000", "durationMillis": "4000", "intensityScoreNormalized": 0.98 },
                                            { "startMillis": "78000", "durationMillis": "4000", "intensityScoreNormalized": 0.95 },
                                            { "startMillis": "150000", "durationMillis": "4000", "intensityScoreNormalized": 0.4 }
                                        ]
                                    }
                                }
                            }
                        }
                    ]
                }
            }
        });
        let mut markers = Vec::new();
        collect_heatmap_markers(&next_payload, &mut markers);
        assert_eq!(markers.len(), 6);
        let (start, end) = select_best_heatmap_window(&mut markers, 200.0).expect("heatmap peak expected");
        assert!(start >= 60.0 && start <= 78.0, "unexpected start {}", start);
        assert!(end > start + 10.0);
    }

    #[test]
    fn test_extract_video_mp4_prefers_480p_avc1_and_flags_atv() {
        let omv_player = json!({
            "videoDetails": {
                "musicVideoType": "MUSIC_VIDEO_TYPE_OMV",
                "author": "TheWeekndVEVO",
                "lengthSeconds": "210"
            },
            "streamingData": {
                "adaptiveFormats": [
                    { "mimeType": "video/mp4; codecs=\"av01.0.08M.08\"", "url": "https://cdn/1080", "width": 1920, "height": 1080 },
                    { "mimeType": "video/mp4; codecs=\"avc1.4d401e\"", "url": "https://cdn/480", "width": 854, "height": 480 },
                    { "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://cdn/audio" }
                ]
            }
        });
        let picked = extract_video_mp4_from_player(&omv_player).expect("should pick 480p avc1");
        assert_eq!(picked.stream_url, "https://cdn/480");
        assert_eq!(picked.height, 480);
        assert!(!picked.is_static_art_track);

        let atv_player = json!({
            "videoDetails": {
                "musicVideoType": "MUSIC_VIDEO_TYPE_ATV",
                "author": "The Weeknd - Topic",
                "lengthSeconds": "200"
            },
            "streamingData": {
                "adaptiveFormats": [
                    { "mimeType": "video/mp4; codecs=\"avc1.4d401f\"", "url": "https://cdn/square", "width": 720, "height": 720 }
                ]
            }
        });
        let picked_atv = extract_video_mp4_from_player(&atv_player).expect("should inspect atv");
        assert!(picked_atv.is_static_art_track);
    }

    #[tokio::test]
    #[ignore]
    async fn live_discovery_smoke_check() {
        let rich = search_music_rich("After Hours The Weeknd", "all").await.expect("rich search failed");
        println!(
            "SEARCH: top={:?} songs={} artists={} albums={} playlists={}",
            rich.top_result.as_ref().map(|t| (&t.kind, &t.title)),
            rich.songs.len(),
            rich.artists.len(),
            rich.albums.len(),
            rich.playlists.len()
        );
        assert!(!rich.songs.is_empty(), "songs empty");
        assert!(!rich.artists.is_empty(), "artists empty");
        assert!(!rich.albums.is_empty(), "albums empty");
        assert!(!rich.playlists.is_empty(), "playlists empty");

        let artist_id = &rich.artists[0].browse_id;
        let artist = browse_artist(artist_id).await.expect("browse_artist failed");
        println!(
            "ARTIST: {} top_songs={} albums={} singles={} featured={} similar={}",
            artist.name,
            artist.top_songs.len(),
            artist.albums.len(),
            artist.singles.len(),
            artist.featured_on.len(),
            artist.similar_artists.len()
        );
        assert!(!artist.name.is_empty());
        assert!(!artist.top_songs.is_empty());

        let album_id = &rich.albums[0].browse_id;
        let album = browse_album(album_id).await.expect("browse_album failed");
        println!(
            "ALBUM: {} by {} ({}) tracks={}",
            album.title,
            album.artist,
            album.year,
            album.tracks.len()
        );
        assert!(!album.title.is_empty());
        assert!(!album.tracks.is_empty());

        let curated = get_curated_playlists(Some("US"), None).await.expect("curated failed");
        println!(
            "CURATED default: moods={} shelves={}",
            curated.moods.len(),
            curated.shelves.len()
        );
        assert!(!curated.moods.is_empty());
        assert!(!curated.shelves.is_empty());

        let chill_params = &curated.moods[0].params;
        let chill_page = get_curated_playlists(Some("US"), Some(chill_params)).await.expect("curated mood failed");
        println!(
            "CURATED mood '{}': shelves={} first_shelf_playlists={}",
            chill_page.selected_title,
            chill_page.shelves.len(),
            chill_page.shelves.first().map(|s| s.playlists.len()).unwrap_or(0)
        );
        assert!(!chill_page.shelves.is_empty());

        let pl_id = &chill_page.shelves[0].playlists[0].browse_id;
        let pl = browse_playlist(pl_id).await.expect("browse_playlist failed");
        println!("PLAYLIST '{}': tracks={}", pl.title, pl.tracks.len());
        assert!(!pl.tracks.is_empty());
    }
}
