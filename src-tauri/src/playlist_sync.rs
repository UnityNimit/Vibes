use crate::auth;
use crate::cache::get_app_dir;
use crate::library;
use crate::models::{Playlist, Song};
use crate::youtube;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
#[cfg(desktop)]
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const YOUTUBE_PLAYLISTS_URL: &str = "https://www.googleapis.com/youtube/v3/playlists";
const YOUTUBE_PLAYLIST_ITEMS_URL: &str = "https://www.googleapis.com/youtube/v3/playlistItems";

const SPOTIFY_AUTH_ENDPOINT: &str = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_ENDPOINT: &str = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE: &str = "https://api.spotify.com/v1";
const SPOTIFY_DESKTOP_PORT: u16 = 43821;
const SPOTIFY_DESKTOP_REDIRECT: &str = "http://127.0.0.1:43821/callback";
const SPOTIFY_MOBILE_REDIRECT: &str = "vibes://spotify-callback";
const SPOTIFY_SCOPES: &str =
    "playlist-read-private playlist-read-collaborative user-library-read user-read-email user-read-private";

const MAX_YT_PLAYLISTS: usize = 50;
const MAX_YT_ITEMS_PER_PLAYLIST: usize = 200;
const MAX_SPOTIFY_PLAYLISTS: usize = 40;
const MAX_SPOTIFY_ITEMS_PER_PLAYLIST: usize = 150;
const MAX_SPOTIFY_LIKED_ITEMS: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistSyncResult {
    pub ok: bool,
    pub provider: String,
    pub imported_count: usize,
    pub updated_count: usize,
    pub skipped_count: usize,
    pub track_count: usize,
    pub needs_reauth: bool,
    pub message: String,
    pub playlists: Vec<Playlist>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoredSpotifySession {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: u64,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub user_name: String,
    #[serde(default)]
    pub user_email: String,
    #[serde(default)]
    pub avatar_url: String,
    #[serde(default)]
    pub last_synced_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotifyAuthStatus {
    pub signed_in: bool,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub avatar_url: Option<String>,
    pub client_id: String,
    pub is_configured: bool,
    pub last_synced_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotifyMobileOAuthPrep {
    pub is_configured: bool,
    pub auth_url: String,
    pub callback_scheme: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct SpotifyOAuthFileConfig {
    #[serde(default)]
    spotify_client_id: String,
}

struct PendingSpotifyMobileOAuth {
    state: String,
    code_verifier: String,
    client_id: String,
}

static SPOTIFY_SESSION: LazyLock<RwLock<Option<StoredSpotifySession>>> =
    LazyLock::new(|| RwLock::new(None));
static SPOTIFY_LOADED: LazyLock<Mutex<bool>> = LazyLock::new(|| Mutex::new(false));
static SPOTIFY_CANCEL_TX: LazyLock<Mutex<Option<oneshot::Sender<()>>>> =
    LazyLock::new(|| Mutex::new(None));
static PENDING_SPOTIFY_MOBILE: LazyLock<Mutex<Option<PendingSpotifyMobileOAuth>>> =
    LazyLock::new(|| Mutex::new(None));

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

fn generate_random_b64url(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG error: {}", e))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

fn compute_pkce_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(hasher.finalize())
}

fn sanitize_synced_id(prefix: &str, raw_id: &str) -> String {
    let clean: String = raw_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    format!("{}_{}", prefix, clean)
}

fn is_valid_spotify_client_id(raw: &str) -> bool {
    let t = raw.trim();
    t.len() >= 16
        && t.len() <= 64
        && t.chars().all(|c| c.is_ascii_hexdigit() || c.is_ascii_alphanumeric())
        && !t.starts_with("YOUR_")
        && !t.contains("PLACEHOLDER")
}

fn clean_yt_artist(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if let Some(stripped) = s.strip_suffix(" - Topic") {
        s = stripped.trim().to_string();
    } else if let Some(stripped) = s.strip_suffix("VEVO") {
        if stripped.trim().len() >= 2 {
            s = stripped.trim().to_string();
        }
    }
    s
}

fn pick_best_yt_thumb(thumbnails: Option<&serde_json::Value>) -> String {
    let Some(t) = thumbnails else {
        return String::new();
    };
    for key in ["maxres", "standard", "high", "medium", "default"] {
        if let Some(url) = t.pointer(&format!("/{}/url", key)).and_then(|v| v.as_str()) {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn extract_spotify_track_query(track: &serde_json::Value) -> Option<String> {
    if let Some(kind) = track.get("type").and_then(|v| v.as_str()) {
        if kind != "track" {
            return None;
        }
    }
    let name = track.get("name").and_then(|v| v.as_str())?.trim();
    if name.is_empty() {
        return None;
    }
    let artist = track
        .pointer("/artists/0/name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if artist.is_empty() {
        Some(name.to_string())
    } else {
        Some(format!("{} {}", name, artist))
    }
}

fn spotify_auth_file() -> PathBuf {
    get_app_dir().join("spotify_auth.json")
}

fn ensure_spotify_loaded() {
    let Ok(mut loaded) = SPOTIFY_LOADED.lock() else {
        return;
    };
    if *loaded {
        return;
    }
    let path = spotify_auth_file();
    let disk = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<StoredSpotifySession>(&s).ok());
    if let Ok(mut guard) = SPOTIFY_SESSION.write() {
        *guard = disk;
    }
    *loaded = true;
}

fn get_spotify_session() -> Option<StoredSpotifySession> {
    ensure_spotify_loaded();
    SPOTIFY_SESSION.read().ok().and_then(|g| g.clone())
}

fn save_spotify_session(session: StoredSpotifySession) -> Result<(), String> {
    ensure_spotify_loaded();
    let json = serde_json::to_string_pretty(&session)
        .map_err(|e| format!("Failed to serialize Spotify session: {}", e))?;
    fs::write(spotify_auth_file(), json)
        .map_err(|e| format!("Failed to persist Spotify session: {}", e))?;
    if let Ok(mut guard) = SPOTIFY_SESSION.write() {
        *guard = Some(session);
    }
    Ok(())
}

const DEFAULT_SPOTIFY_CLIENT_ID: &str = "e4d846b0dec24927b63f0386661148e2";

fn resolve_spotify_client_id() -> String {
    if let Some(sess) = get_spotify_session() {
        if is_valid_spotify_client_id(&sess.client_id) {
            return sess.client_id.trim().to_string();
        }
    }
    if let Ok(env_id) = std::env::var("VIBES_SPOTIFY_CLIENT_ID") {
        if is_valid_spotify_client_id(&env_id) {
            return env_id.trim().to_string();
        }
    }
    if let Some(compiled) = option_env!("VIBES_SPOTIFY_CLIENT_ID") {
        if is_valid_spotify_client_id(compiled) {
            return compiled.trim().to_string();
        }
    }
    let cfg_path = get_app_dir().join("spotify-oauth.json");
    if let Some(cfg) = fs::read_to_string(cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<SpotifyOAuthFileConfig>(&s).ok())
    {
        if is_valid_spotify_client_id(&cfg.spotify_client_id) {
            return cfg.spotify_client_id.trim().to_string();
        }
    }
    DEFAULT_SPOTIFY_CLIENT_ID.to_string()
}

pub fn get_spotify_auth_status() -> SpotifyAuthStatus {
    let client_id = resolve_spotify_client_id();
    let is_configured = !client_id.is_empty();
    if let Some(sess) = get_spotify_session() {
        let signed_in = !sess.access_token.is_empty() && !sess.user_id.is_empty();
        SpotifyAuthStatus {
            signed_in,
            user_name: if signed_in && !sess.user_name.is_empty() {
                Some(sess.user_name)
            } else {
                None
            },
            user_email: if signed_in && !sess.user_email.is_empty() {
                Some(sess.user_email)
            } else {
                None
            },
            avatar_url: if signed_in && !sess.avatar_url.is_empty() {
                Some(sess.avatar_url)
            } else {
                None
            },
            client_id,
            is_configured,
            last_synced_at: sess.last_synced_at,
        }
    } else {
        SpotifyAuthStatus {
            signed_in: false,
            user_name: None,
            user_email: None,
            avatar_url: None,
            client_id,
            is_configured,
            last_synced_at: None,
        }
    }
}

pub fn set_spotify_client_id(raw_id: String) -> Result<SpotifyAuthStatus, String> {
    let trimmed = raw_id.trim().to_string();
    if !trimmed.is_empty() && !is_valid_spotify_client_id(&trimmed) {
        return Err("Enter a valid Spotify Client ID from developer.spotify.com".to_string());
    }
    let mut sess = get_spotify_session().unwrap_or_default();
    sess.client_id = trimmed;
    save_spotify_session(sess)?;
    Ok(get_spotify_auth_status())
}

pub fn spotify_sign_out() -> Result<SpotifyAuthStatus, String> {
    let kept_client_id = resolve_spotify_client_id();
    let sess = StoredSpotifySession {
        client_id: kept_client_id,
        ..Default::default()
    };
    save_spotify_session(sess)?;
    if let Ok(mut pending) = PENDING_SPOTIFY_MOBILE.lock() {
        *pending = None;
    }
    Ok(get_spotify_auth_status())
}

fn build_spotify_auth_url(
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> String {
    let params = [
        ("client_id", client_id),
        ("response_type", "code"),
        ("redirect_uri", redirect_uri),
        ("scope", SPOTIFY_SCOPES),
        ("code_challenge_method", "S256"),
        ("code_challenge", code_challenge),
        ("state", state),
        ("show_dialog", "true"),
    ];
    let q: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, url_encode(v)))
        .collect();
    format!("{}?{}", SPOTIFY_AUTH_ENDPOINT, q.join("&"))
}

fn build_callback_html(service: &str, ok: bool, detail: &str) -> String {
    let title = if ok {
        format!("Connected to {service}")
    } else {
        format!("{service} connection interrupted")
    };
    let subtitle = if ok {
        "You can close this browser tab and return to Vibes."
    } else {
        detail
    };
    let dot = if ok { "#22c55e" } else { "#ef4444" };
    format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>{title}</title><style>html,body{{margin:0;height:100%;background:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center}}.card{{background:#0e0e12;border-radius:28px;padding:36px 40px;text-align:center;max-width:380px}}.dot{{width:12px;height:12px;border-radius:99px;background:{dot};margin:0 auto 16px}}h1{{font-size:20px;margin:0 0 8px}}p{{font-size:13px;color:#9ca3af;margin:0}}</style></head><body><div class="card"><div class="dot"></div><h1>{title}</h1><p>{subtitle}</p></div></body></html>"#
    )
}

async fn write_http_response(stream: &mut tokio::net::TcpStream, status: &str, html: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
}

#[cfg(desktop)]
fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg(not(desktop))]
fn focus_main_window(_app: &AppHandle) {}

#[derive(Deserialize)]
struct SpotifyTokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default = "default_expires_in")]
    expires_in: u64,
}

fn default_expires_in() -> u64 {
    3600
}

async fn exchange_spotify_token(
    client_id: &str,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<SpotifyTokenResponse, String> {
    let form = [
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ];
    let resp = youtube::HTTP_CLIENT
        .post(SPOTIFY_TOKEN_ENDPOINT)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Spotify token network error: {}", e))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Spotify token exchange failed ({}): {}", status, body));
    }
    serde_json::from_str::<SpotifyTokenResponse>(&body)
        .map_err(|e| format!("Invalid Spotify token JSON: {}", e))
}

async fn refresh_spotify_access_token(sess: &StoredSpotifySession) -> Result<StoredSpotifySession, String> {
    let refresh_tok = sess
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "SPOTIFY_NEEDS_REAUTH".to_string())?;
    let client_id = if is_valid_spotify_client_id(&sess.client_id) {
        sess.client_id.clone()
    } else {
        resolve_spotify_client_id()
    };
    if client_id.is_empty() {
        return Err("SPOTIFY_NEEDS_REAUTH".to_string());
    }
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_tok),
        ("client_id", client_id.as_str()),
    ];
    let resp = youtube::HTTP_CLIENT
        .post(SPOTIFY_TOKEN_ENDPOINT)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Spotify refresh network error: {}", e))?;
    if !resp.status().is_success() {
        return Err("SPOTIFY_NEEDS_REAUTH".to_string());
    }
    let tok: SpotifyTokenResponse = resp
        .json()
        .await
        .map_err(|_| "SPOTIFY_NEEDS_REAUTH".to_string())?;
    let mut updated = sess.clone();
    updated.access_token = tok.access_token;
    if let Some(new_ref) = tok.refresh_token {
        if !new_ref.is_empty() {
            updated.refresh_token = Some(new_ref);
        }
    }
    updated.expires_at = now_secs() + tok.expires_in;
    save_spotify_session(updated.clone())?;
    Ok(updated)
}

async fn get_valid_spotify_token(force_refresh: bool) -> Result<String, String> {
    let sess = get_spotify_session().ok_or_else(|| "SPOTIFY_NEEDS_REAUTH".to_string())?;
    if sess.access_token.is_empty() {
        return Err("SPOTIFY_NEEDS_REAUTH".to_string());
    }
    if !force_refresh && sess.expires_at > now_secs() + 60 {
        return Ok(sess.access_token);
    }
    let refreshed = refresh_spotify_access_token(&sess).await?;
    Ok(refreshed.access_token)
}

async fn finish_spotify_session(
    client_id: String,
    tok: SpotifyTokenResponse,
) -> Result<SpotifyAuthStatus, String> {
    let me_resp = youtube::HTTP_CLIENT
        .get(format!("{}/me", SPOTIFY_API_BASE))
        .bearer_auth(&tok.access_token)
        .send()
        .await
        .map_err(|e| format!("Failed fetching Spotify profile: {}", e))?;
    if !me_resp.status().is_success() {
        let code = me_resp.status();
        if code.as_u16() == 403 {
            return Err("Spotify rejected access (403). Add your Spotify account email under Users & Access in the Spotify Developer Dashboard.".to_string());
        }
        return Err(format!("Spotify profile request failed ({})", code));
    }
    let me: serde_json::Value = me_resp
        .json()
        .await
        .map_err(|e| format!("Invalid Spotify profile JSON: {}", e))?;

    let user_id = me.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let user_name = me
        .get("display_name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| me.get("id").and_then(|v| v.as_str()).unwrap_or("Spotify User"))
        .to_string();
    let user_email = me.get("email").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let avatar_url = me
        .pointer("/images/0/url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let prev = get_spotify_session();
    let preserved_refresh = tok
        .refresh_token
        .or_else(|| prev.as_ref().filter(|p| p.user_id == user_id).and_then(|p| p.refresh_token.clone()));

    let sess = StoredSpotifySession {
        client_id,
        access_token: tok.access_token,
        refresh_token: preserved_refresh,
        expires_at: now_secs() + tok.expires_in,
        user_id,
        user_name,
        user_email,
        avatar_url,
        last_synced_at: prev.and_then(|p| p.last_synced_at),
    };
    save_spotify_session(sess)?;
    Ok(get_spotify_auth_status())
}

pub async fn spotify_sign_in_desktop(app: AppHandle) -> Result<SpotifyAuthStatus, String> {
    let client_id = resolve_spotify_client_id();
    if client_id.is_empty() {
        return Err(
            "Configure your Spotify Client ID in Settings first (redirect URI: http://127.0.0.1:43821/callback)."
                .to_string(),
        );
    }

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    if let Ok(mut guard) = SPOTIFY_CANCEL_TX.lock() {
        if let Some(prev) = guard.take() {
            let _ = prev.send(());
        }
        *guard = Some(cancel_tx);
    }

    let listener = TcpListener::bind(("127.0.0.1", SPOTIFY_DESKTOP_PORT))
        .await
        .map_err(|e| {
            format!(
                "Could not bind Spotify callback port {}: {}",
                SPOTIFY_DESKTOP_PORT, e
            )
        })?;

    let verifier = generate_random_b64url(48)?;
    let challenge = compute_pkce_challenge(&verifier);
    let state = generate_random_b64url(24)?;
    let auth_url = build_spotify_auth_url(&client_id, SPOTIFY_DESKTOP_REDIRECT, &state, &challenge);

    app.opener()
        .open_url(&auth_url, None::<String>)
        .map_err(|e| format!("Could not open browser for Spotify login: {}", e))?;

    let deadline = tokio::time::sleep(Duration::from_secs(180));
    tokio::pin!(deadline);

    let auth_code = loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                return Err("cancelled".to_string());
            }
            _ = &mut deadline => {
                return Err("Spotify sign-in timed out".to_string());
            }
            accept = listener.accept() => {
                let (mut stream, _) = accept.map_err(|e| format!("Callback error: {}", e))?;
                let mut buf = [0u8; 8192];
                let n = match stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => continue,
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let target = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                if !target.starts_with("/callback") {
                    let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                }
                let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
                let params = auth::parse_query_params(query);
                if let Some(err) = params.get("error") {
                    let msg = params.get("error_description").cloned().unwrap_or_else(|| err.clone());
                    write_http_response(&mut stream, "400 Bad Request", &build_callback_html("Spotify", false, &msg)).await;
                    focus_main_window(&app);
                    return Err(if err == "access_denied" { "cancelled".to_string() } else { format!("Spotify sign-in declined: {}", msg) });
                }
                if params.get("state").map(String::as_str).unwrap_or("") != state {
                    write_http_response(&mut stream, "400 Bad Request", &build_callback_html("Spotify", false, "State mismatch.")).await;
                    return Err("Invalid Spotify OAuth state".to_string());
                }
                let Some(code) = params.get("code").cloned() else {
                    write_http_response(&mut stream, "400 Bad Request", &build_callback_html("Spotify", false, "Missing code.")).await;
                    return Err("Missing authorization code from Spotify".to_string());
                };
                write_http_response(&mut stream, "200 OK", &build_callback_html("Spotify", true, "")).await;
                break code;
            }
        }
    };

    if let Ok(mut guard) = SPOTIFY_CANCEL_TX.lock() {
        *guard = None;
    }
    focus_main_window(&app);

    let tok = exchange_spotify_token(&client_id, &auth_code, &verifier, SPOTIFY_DESKTOP_REDIRECT).await?;
    finish_spotify_session(client_id, tok).await
}

pub fn spotify_prepare_mobile_oauth() -> Result<SpotifyMobileOAuthPrep, String> {
    let client_id = resolve_spotify_client_id();
    if client_id.is_empty() {
        return Ok(SpotifyMobileOAuthPrep {
            is_configured: false,
            auth_url: String::new(),
            callback_scheme: "vibes".to_string(),
        });
    }
    let verifier = generate_random_b64url(48)?;
    let challenge = compute_pkce_challenge(&verifier);
    let state = generate_random_b64url(24)?;
    let auth_url = build_spotify_auth_url(&client_id, SPOTIFY_MOBILE_REDIRECT, &state, &challenge);

    if let Ok(mut pending) = PENDING_SPOTIFY_MOBILE.lock() {
        *pending = Some(PendingSpotifyMobileOAuth {
            state,
            code_verifier: verifier,
            client_id,
        });
    }
    Ok(SpotifyMobileOAuthPrep {
        is_configured: true,
        auth_url,
        callback_scheme: "vibes".to_string(),
    })
}

pub async fn spotify_complete_mobile_oauth(callback_url: String) -> Result<SpotifyAuthStatus, String> {
    let pending = PENDING_SPOTIFY_MOBILE
        .lock()
        .map_err(|_| "Spotify auth lock poisoned".to_string())?
        .take()
        .ok_or_else(|| "No pending Spotify sign-in request".to_string())?;

    let query = callback_url.split_once('?').map(|(_, q)| q).unwrap_or("");
    let params = auth::parse_query_params(query);
    if let Some(err) = params.get("error") {
        if err == "access_denied" {
            return Err("cancelled".to_string());
        }
        return Err(format!("Spotify sign-in failed: {}", err));
    }
    if params.get("state").map(String::as_str).unwrap_or("") != pending.state {
        return Err("Invalid Spotify OAuth state".to_string());
    }
    let code = params
        .get("code")
        .cloned()
        .ok_or_else(|| "Missing Spotify authorization code".to_string())?;
    let tok = exchange_spotify_token(
        &pending.client_id,
        &code,
        &pending.code_verifier,
        SPOTIFY_MOBILE_REDIRECT,
    )
    .await?;
    finish_spotify_session(pending.client_id, tok).await
}

// =============================================================================
// YouTube Account Playlist Auto-Import (YouTube Data API v3, read-only)
// =============================================================================

async fn yt_api_get(url: &str, token: &str) -> Result<reqwest::Response, String> {
    youtube::HTTP_CLIENT
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("YouTube API network error: {}", e))
}

fn parse_yt_error_reason(body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(reason) = val.pointer("/error/errors/0/reason").and_then(|v| v.as_str()) {
            return reason.to_string();
        }
        if let Some(status) = val.pointer("/error/status").and_then(|v| v.as_str()) {
            return status.to_string();
        }
    }
    String::new()
}

pub async fn import_youtube_account_playlists(respect_deletes: bool) -> Result<PlaylistSyncResult, String> {
    let mut token = auth::get_valid_access_token(false).await?;
    let mut playlist_meta: Vec<(String, String, String)> = Vec::new();
    let mut page_token: Option<String> = None;
    let mut retried_401 = false;

    loop {
        let mut url = format!(
            "{}?part=snippet,contentDetails&mine=true&maxResults=50",
            YOUTUBE_PLAYLISTS_URL
        );
        if let Some(ref pt) = page_token {
            url.push_str(&format!("&pageToken={}", url_encode(pt)));
        }

        let resp = yt_api_get(&url, &token).await?;
        let status = resp.status();
        if status.as_u16() == 401 && !retried_401 {
            retried_401 = true;
            token = auth::get_valid_access_token(true).await?;
            continue;
        }
        let body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let reason = parse_yt_error_reason(&body);
            let playlists = library::get_playlists().unwrap_or_default();
            if reason == "insufficientPermissions" || reason == "PERMISSION_DENIED" || body.contains("insufficient authentication scopes") {
                return Ok(PlaylistSyncResult {
                    ok: false,
                    provider: "youtube".to_string(),
                    imported_count: 0,
                    updated_count: 0,
                    skipped_count: 0,
                    track_count: 0,
                    needs_reauth: true,
                    message: "Sign in again with Google to allow YouTube playlist reading".to_string(),
                    playlists,
                });
            }
            if reason == "accessNotConfigured" || body.contains("has not been used in project") {
                return Ok(PlaylistSyncResult {
                    ok: false,
                    provider: "youtube".to_string(),
                    imported_count: 0,
                    updated_count: 0,
                    skipped_count: 0,
                    track_count: 0,
                    needs_reauth: false,
                    message: "Enable YouTube Data API v3 in Google Cloud Console".to_string(),
                    playlists,
                });
            }
            if reason == "youtubeSignupRequired" {
                return Ok(PlaylistSyncResult {
                    ok: true,
                    provider: "youtube".to_string(),
                    imported_count: 0,
                    updated_count: 0,
                    skipped_count: 0,
                    track_count: 0,
                    needs_reauth: false,
                    message: "No YouTube channel playlists found on this account".to_string(),
                    playlists,
                });
            }
            return Err(format!("YouTube playlists request failed ({})", status));
        }

        let json: serde_json::Value = serde_json::from_str(&body)
            .map_err(|e| format!("Invalid YouTube playlists JSON: {}", e))?;
        if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
            for item in items {
                if playlist_meta.len() >= MAX_YT_PLAYLISTS {
                    break;
                }
                let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                let title = item
                    .pointer("/snippet/title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("YouTube Playlist")
                    .trim();
                let thumb = pick_best_yt_thumb(item.pointer("/snippet/thumbnails"));
                if !id.is_empty() && !title.is_empty() {
                    playlist_meta.push((id.to_string(), title.to_string(), thumb));
                }
            }
        }
        page_token = json
            .get("nextPageToken")
            .and_then(|v| v.as_str())
            .map(String::from);
        if page_token.is_none() || playlist_meta.len() >= MAX_YT_PLAYLISTS {
            break;
        }
    }

    let mut imported_count = 0usize;
    let mut updated_count = 0usize;
    let mut skipped_count = 0usize;
    let mut total_tracks = 0usize;

    for (yt_id, title, cover_thumb) in playlist_meta {
        let mut songs: Vec<Song> = Vec::new();
        let mut seen_ids = HashSet::new();
        let mut item_token: Option<String> = None;

        loop {
            let mut url = format!(
                "{}?part=snippet,contentDetails&playlistId={}&maxResults=50",
                YOUTUBE_PLAYLIST_ITEMS_URL,
                url_encode(&yt_id)
            );
            if let Some(ref pt) = item_token {
                url.push_str(&format!("&pageToken={}", url_encode(pt)));
            }
            let Ok(resp) = yt_api_get(&url, &token).await else {
                break;
            };
            if !resp.status().is_success() {
                break;
            }
            let Ok(json) = resp.json::<serde_json::Value>().await else {
                break;
            };
            if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
                for item in items {
                    if songs.len() >= MAX_YT_ITEMS_PER_PLAYLIST {
                        break;
                    }
                    let vid = item
                        .pointer("/contentDetails/videoId")
                        .or_else(|| item.pointer("/snippet/resourceId/videoId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let s_title = item
                        .pointer("/snippet/title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if vid.is_empty()
                        || s_title.is_empty()
                        || s_title == "Deleted video"
                        || s_title == "Private video"
                    {
                        continue;
                    }
                    if !seen_ids.insert(vid.to_string()) {
                        continue;
                    }
                    let channel = item
                        .pointer("/snippet/videoOwnerChannelTitle")
                        .or_else(|| item.pointer("/snippet/channelTitle"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("YouTube");
                    let artist = clean_yt_artist(channel);
                    let thumb = pick_best_yt_thumb(item.pointer("/snippet/thumbnails"));
                    songs.push(Song {
                        id: vid.to_string(),
                        title: s_title.to_string(),
                        artist: if artist.is_empty() { "YouTube".to_string() } else { artist },
                        album: String::new(),
                        duration: String::new(),
                        thumb: if thumb.is_empty() {
                            format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid)
                        } else {
                            thumb
                        },
                        artist_id: None,
                        album_id: None,
                    });
                }
            }
            item_token = json
                .get("nextPageToken")
                .and_then(|v| v.as_str())
                .map(String::from);
            if item_token.is_none() || songs.len() >= MAX_YT_ITEMS_PER_PLAYLIST {
                break;
            }
        }

        if songs.is_empty() {
            skipped_count += 1;
            continue;
        }
        let now = now_secs();
        let pl = Playlist {
            id: sanitize_synced_id("ytimp", &yt_id),
            name: title,
            created_at: now,
            updated_at: now,
            songs,
            kind: "playlist".to_string(),
            browse_id: Some(format!("VL{}", yt_id)),
            artist: None,
            year: None,
            cover_thumb: if cover_thumb.is_empty() { None } else { Some(cover_thumb) },
        };
        let track_len = pl.songs.len();
        match library::upsert_synced_playlist(pl, respect_deletes)? {
            Some((_saved, true)) => {
                imported_count += 1;
                total_tracks += track_len;
            }
            Some((_saved, false)) => {
                updated_count += 1;
                total_tracks += track_len;
            }
            None => {
                skipped_count += 1;
            }
        }
    }

    let playlists = library::get_playlists().unwrap_or_default();
    let msg = if imported_count > 0 {
        format!("Imported {} YouTube {}", imported_count, if imported_count == 1 { "playlist" } else { "playlists" })
    } else if updated_count > 0 {
        format!("Synced {} YouTube {}", updated_count, if updated_count == 1 { "playlist" } else { "playlists" })
    } else {
        "YouTube playlists are up to date".to_string()
    };

    Ok(PlaylistSyncResult {
        ok: true,
        provider: "youtube".to_string(),
        imported_count,
        updated_count,
        skipped_count,
        track_count: total_tracks,
        needs_reauth: false,
        message: msg,
        playlists,
    })
}

// =============================================================================
// Spotify Account Playlist Auto-Import (Spotify Web API + YouTube matching)
// =============================================================================

async fn resolve_queries_to_songs(queries: Vec<String>) -> Vec<Song> {
    let mut resolved = Vec::new();
    let mut seen_ids = HashSet::new();
    for chunk in queries.chunks(6) {
        let mut handles = Vec::new();
        for q in chunk {
            let query = q.clone();
            handles.push(tokio::spawn(async move {
                match youtube::search_songs(&query).await {
                    Ok(page) => page.songs.into_iter().next(),
                    Err(_) => None,
                }
            }));
        }
        for handle in handles {
            if let Ok(Some(song)) = handle.await {
                if seen_ids.insert(song.id.clone()) {
                    resolved.push(song);
                }
            }
        }
    }
    resolved
}

async fn spotify_api_get(url: &str, token: &str) -> Result<reqwest::Response, String> {
    youtube::HTTP_CLIENT
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Spotify API network error: {}", e))
}

pub async fn import_spotify_account_playlists(respect_deletes: bool) -> Result<PlaylistSyncResult, String> {
    let mut token = match get_valid_spotify_token(false).await {
        Ok(t) => t,
        Err(_) => {
            return Ok(PlaylistSyncResult {
                ok: false,
                provider: "spotify".to_string(),
                imported_count: 0,
                updated_count: 0,
                skipped_count: 0,
                track_count: 0,
                needs_reauth: true,
                message: "Connect Spotify to import playlists".to_string(),
                playlists: library::get_playlists().unwrap_or_default(),
            });
        }
    };

    let mut playlist_meta: Vec<(String, String, String)> = Vec::new();
    let mut next_url: Option<String> = Some(format!("{}/me/playlists?limit=50", SPOTIFY_API_BASE));
    let mut retried_401 = false;

    while let Some(url) = next_url.take() {
        let resp = spotify_api_get(&url, &token).await?;
        let status = resp.status();
        if status.as_u16() == 401 && !retried_401 {
            retried_401 = true;
            token = get_valid_spotify_token(true).await.map_err(|_| "SPOTIFY_NEEDS_REAUTH".to_string())?;
            next_url = Some(url);
            continue;
        }
        if status.as_u16() == 403 {
            return Ok(PlaylistSyncResult {
                ok: false,
                provider: "spotify".to_string(),
                imported_count: 0,
                updated_count: 0,
                skipped_count: 0,
                track_count: 0,
                needs_reauth: false,
                message: "Spotify returned 403 — check Users & Access allowlist in Spotify Dashboard".to_string(),
                playlists: library::get_playlists().unwrap_or_default(),
            });
        }
        if !status.is_success() {
            return Err(format!("Spotify playlists request failed ({})", status));
        }
        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Spotify playlists JSON: {}", e))?;
        if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
            for item in items {
                if playlist_meta.len() >= MAX_SPOTIFY_PLAYLISTS {
                    break;
                }
                let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("Spotify Playlist").trim();
                let cover = item.pointer("/images/0/url").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !id.is_empty() && !name.is_empty() {
                    playlist_meta.push((id.to_string(), name.to_string(), cover.to_string()));
                }
            }
        }
        if playlist_meta.len() < MAX_SPOTIFY_PLAYLISTS {
            next_url = json.get("next").and_then(|v| v.as_str()).map(String::from);
        }
    }

    let mut imported_count = 0usize;
    let mut updated_count = 0usize;
    let mut skipped_count = 0usize;
    let mut total_tracks = 0usize;

    for (sp_id, name, cover_thumb) in playlist_meta {
        let mut queries = Vec::new();
        let mut tracks_url: Option<String> = Some(format!(
            "{}/playlists/{}/tracks?limit=100",
            SPOTIFY_API_BASE,
            url_encode(&sp_id)
        ));
        while let Some(url) = tracks_url.take() {
            let Ok(resp) = spotify_api_get(&url, &token).await else {
                break;
            };
            if !resp.status().is_success() {
                break;
            }
            let Ok(json) = resp.json::<serde_json::Value>().await else {
                break;
            };
            if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
                for item in items {
                    if queries.len() >= MAX_SPOTIFY_ITEMS_PER_PLAYLIST {
                        break;
                    }
                    if let Some(track) = item.get("track") {
                        if let Some(q) = extract_spotify_track_query(track) {
                            queries.push(q);
                        }
                    }
                }
            }
            if queries.len() < MAX_SPOTIFY_ITEMS_PER_PLAYLIST {
                tracks_url = json.get("next").and_then(|v| v.as_str()).map(String::from);
            }
        }

        if queries.is_empty() {
            skipped_count += 1;
            continue;
        }
        let songs = resolve_queries_to_songs(queries).await;
        if songs.is_empty() {
            skipped_count += 1;
            continue;
        }
        let now = now_secs();
        let pl = Playlist {
            id: sanitize_synced_id("spimp", &sp_id),
            name,
            created_at: now,
            updated_at: now,
            songs,
            kind: "playlist".to_string(),
            browse_id: None,
            artist: None,
            year: None,
            cover_thumb: if cover_thumb.is_empty() { None } else { Some(cover_thumb) },
        };
        let track_len = pl.songs.len();
        match library::upsert_synced_playlist(pl, respect_deletes)? {
            Some((_saved, true)) => {
                imported_count += 1;
                total_tracks += track_len;
            }
            Some((_saved, false)) => {
                updated_count += 1;
                total_tracks += track_len;
            }
            None => skipped_count += 1,
        }
    }

    // Also import Spotify Liked Songs (up to 100 tracks) into a dedicated playlist
    let mut liked_queries = Vec::new();
    let mut liked_url: Option<String> = Some(format!("{}/me/tracks?limit=50", SPOTIFY_API_BASE));
    while let Some(url) = liked_url.take() {
        let Ok(resp) = spotify_api_get(&url, &token).await else {
            break;
        };
        if !resp.status().is_success() {
            break;
        }
        let Ok(json) = resp.json::<serde_json::Value>().await else {
            break;
        };
        if let Some(items) = json.get("items").and_then(|v| v.as_array()) {
            for item in items {
                if liked_queries.len() >= MAX_SPOTIFY_LIKED_ITEMS {
                    break;
                }
                if let Some(track) = item.get("track") {
                    if let Some(q) = extract_spotify_track_query(track) {
                        liked_queries.push(q);
                    }
                }
            }
        }
        if liked_queries.len() < MAX_SPOTIFY_LIKED_ITEMS {
            liked_url = json.get("next").and_then(|v| v.as_str()).map(String::from);
        }
    }
    if !liked_queries.is_empty() {
        let songs = resolve_queries_to_songs(liked_queries).await;
        if !songs.is_empty() {
            let now = now_secs();
            let pl = Playlist {
                id: "spimp_liked_songs".to_string(),
                name: "Spotify Liked Songs".to_string(),
                created_at: now,
                updated_at: now,
                songs,
                kind: "playlist".to_string(),
                browse_id: None,
                artist: None,
                year: None,
                cover_thumb: None,
            };
            let track_len = pl.songs.len();
            match library::upsert_synced_playlist(pl, respect_deletes)? {
                Some((_saved, true)) => {
                    imported_count += 1;
                    total_tracks += track_len;
                }
                Some((_saved, false)) => {
                    updated_count += 1;
                    total_tracks += track_len;
                }
                None => skipped_count += 1,
            }
        }
    }

    if let Some(mut sess) = get_spotify_session() {
        sess.last_synced_at = Some(now_secs());
        let _ = save_spotify_session(sess);
    }

    let playlists = library::get_playlists().unwrap_or_default();
    let msg = if imported_count > 0 {
        format!(
            "Imported {} Spotify {} ({} tracks)",
            imported_count,
            if imported_count == 1 { "playlist" } else { "playlists" },
            total_tracks
        )
    } else if updated_count > 0 {
        format!(
            "Synced {} Spotify {}",
            updated_count,
            if updated_count == 1 { "playlist" } else { "playlists" }
        )
    } else {
        "Spotify playlists are up to date".to_string()
    };

    Ok(PlaylistSyncResult {
        ok: true,
        provider: "spotify".to_string(),
        imported_count,
        updated_count,
        skipped_count,
        track_count: total_tracks,
        needs_reauth: false,
        message: msg,
        playlists,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_clean_yt_artist_and_ids() {
        assert_eq!(clean_yt_artist("Daft Punk - Topic"), "Daft Punk");
        assert_eq!(clean_yt_artist("TaylorSwiftVEVO"), "TaylorSwift");
        assert_eq!(clean_yt_artist("Regular Channel"), "Regular Channel");
        assert_eq!(sanitize_synced_id("ytimp", "PL123-abc!"), "ytimp_PL123-abc");
        assert_eq!(sanitize_synced_id("spimp", "37i9dQZF1DXcBWIGoYBM5M"), "spimp_37i9dQZF1DXcBWIGoYBM5M");
    }

    #[test]
    fn test_extract_spotify_track_query() {
        let track = json!({
            "type": "track",
            "name": "Starboy",
            "artists": [{ "name": "The Weeknd" }]
        });
        assert_eq!(extract_spotify_track_query(&track), Some("Starboy The Weeknd".to_string()));

        let episode = json!({
            "type": "episode",
            "name": "Podcast Ep 1",
            "artists": []
        });
        assert_eq!(extract_spotify_track_query(&episode), None);
    }

    #[test]
    fn test_build_spotify_auth_url_pkce() {
        let url = build_spotify_auth_url("abcdef1234567890", SPOTIFY_DESKTOP_REDIRECT, "st", "chal");
        assert!(url.starts_with(SPOTIFY_AUTH_ENDPOINT));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("127.0.0.1%3A43821%2Fcallback"));
        assert!(url.contains("playlist-read-private"));
    }

    #[test]
    fn test_parse_yt_error_reason() {
        let body = r#"{"error":{"errors":[{"reason":"insufficientPermissions"}]}}"#;
        assert_eq!(parse_yt_error_reason(body), "insufficientPermissions");
    }
}
