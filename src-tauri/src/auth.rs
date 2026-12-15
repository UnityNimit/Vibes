use crate::cache::get_app_dir;
use crate::models::{GoogleAuthProof, GoogleAuthStatus, GoogleUser, MobileOAuthPrep};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
#[cfg(desktop)]
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const EMBEDDED_OAUTH_CONFIG: &str =
    include_str!(concat!(env!("OUT_DIR"), "/embedded_google_oauth.json"));
const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_OAUTH_SCOPES: &str =
    "openid email profile https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/youtube.readonly";

#[derive(Debug, Clone, Default, Deserialize)]
struct RawOAuthConfig {
    #[serde(default)]
    desktop_client_id: String,
    #[serde(default)]
    desktop_client_secret: String,
    #[serde(default)]
    web_client_id: String,
    #[serde(default)]
    android_client_id: String,
    #[serde(default)]
    ios_client_id: String,
    #[serde(default)]
    social_api_url: String,
}

#[derive(Debug, Clone)]
pub struct GoogleOAuthConfig {
    pub desktop_client_id: String,
    pub desktop_client_secret: String,
    pub web_client_id: String,
    pub android_client_id: String,
    pub ios_client_id: String,
    pub social_api_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredGoogleSession {
    pub user: GoogleUser,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub id_token: Option<String>,
    pub expires_at: u64,
    pub auth_provider: String,
    #[serde(default)]
    pub last_synced_at: Option<u64>,
    #[serde(default)]
    pub drive_file_id: Option<String>,
    #[serde(default)]
    pub needs_reauth: bool,
}

struct PendingMobileOAuth {
    state: String,
    code_verifier: String,
    client_id: String,
    redirect_uri: String,
    provider: String,
}

static SESSION_CACHE: LazyLock<RwLock<Option<StoredGoogleSession>>> =
    LazyLock::new(|| RwLock::new(None));
static SESSION_LOADED: LazyLock<Mutex<bool>> = LazyLock::new(|| Mutex::new(false));
static DESKTOP_CANCEL_TX: LazyLock<Mutex<Option<oneshot::Sender<()>>>> =
    LazyLock::new(|| Mutex::new(None));
static PENDING_MOBILE_OAUTH: LazyLock<Mutex<Option<PendingMobileOAuth>>> =
    LazyLock::new(|| Mutex::new(None));

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn is_valid_config_value(val: &str) -> bool {
    let trimmed = val.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with("YOUR_")
        && !trimmed.contains("REPLACE_ME")
        && !trimmed.contains("PLACEHOLDER")
}

fn pick_config_value(env_val: Option<&str>, runtime_val: &str, embedded_val: &str) -> String {
    if let Some(v) = env_val {
        if is_valid_config_value(v) {
            return v.trim().to_string();
        }
    }
    if is_valid_config_value(runtime_val) {
        return runtime_val.trim().to_string();
    }
    if is_valid_config_value(embedded_val) {
        return embedded_val.trim().to_string();
    }
    String::new()
}

pub fn load_oauth_config() -> GoogleOAuthConfig {
    let embedded: RawOAuthConfig = serde_json::from_str(EMBEDDED_OAUTH_CONFIG).unwrap_or_default();
    let runtime_path = get_app_dir().join("google-oauth.json");
    let runtime: RawOAuthConfig = fs::read_to_string(runtime_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    GoogleOAuthConfig {
        desktop_client_id: pick_config_value(
            option_env!("VIBES_GOOGLE_DESKTOP_CLIENT_ID"),
            &runtime.desktop_client_id,
            &embedded.desktop_client_id,
        ),
        desktop_client_secret: pick_config_value(
            option_env!("VIBES_GOOGLE_DESKTOP_CLIENT_SECRET"),
            &runtime.desktop_client_secret,
            &embedded.desktop_client_secret,
        ),
        web_client_id: pick_config_value(
            option_env!("VIBES_GOOGLE_WEB_CLIENT_ID"),
            &runtime.web_client_id,
            &embedded.web_client_id,
        ),
        android_client_id: pick_config_value(
            option_env!("VIBES_GOOGLE_ANDROID_CLIENT_ID"),
            &runtime.android_client_id,
            &embedded.android_client_id,
        ),
        ios_client_id: pick_config_value(
            option_env!("VIBES_GOOGLE_IOS_CLIENT_ID"),
            &runtime.ios_client_id,
            &embedded.ios_client_id,
        ),
        social_api_url: pick_config_value(
            option_env!("VIBES_SOCIAL_API_URL"),
            &runtime.social_api_url,
            &embedded.social_api_url,
        ),
    }
}

pub fn get_social_api_url() -> String {
    load_oauth_config().social_api_url
}

pub fn is_platform_configured(cfg: &GoogleOAuthConfig) -> bool {
    #[cfg(target_os = "android")]
    {
        !cfg.web_client_id.is_empty() || !cfg.android_client_id.is_empty()
    }
    #[cfg(target_os = "ios")]
    {
        !cfg.ios_client_id.is_empty()
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        !cfg.desktop_client_id.is_empty()
    }
}

pub fn reversed_google_scheme(client_id: &str) -> String {
    let trimmed = client_id.trim();
    let prefix = trimmed
        .strip_suffix(".apps.googleusercontent.com")
        .unwrap_or(trimmed);
    format!("com.googleusercontent.apps.{}", prefix)
}

fn auth_file_path() -> PathBuf {
    get_app_dir().join("google_auth.json")
}

fn ensure_session_loaded() {
    let Ok(mut loaded) = SESSION_LOADED.lock() else {
        return;
    };
    if *loaded {
        return;
    }
    let path = auth_file_path();
    let disk_session = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<StoredGoogleSession>(&s).ok());
    if let Ok(mut guard) = SESSION_CACHE.write() {
        *guard = disk_session;
    }
    *loaded = true;
}

pub fn get_stored_session() -> Option<StoredGoogleSession> {
    ensure_session_loaded();
    SESSION_CACHE.read().ok().and_then(|g| g.clone())
}

pub fn save_stored_session(session: StoredGoogleSession) -> Result<(), String> {
    ensure_session_loaded();
    let path = auth_file_path();
    let json_str = serde_json::to_string_pretty(&session)
        .map_err(|e| format!("Failed to serialize auth session: {}", e))?;
    fs::write(&path, json_str).map_err(|e| format!("Failed to persist auth session: {}", e))?;
    if let Ok(mut guard) = SESSION_CACHE.write() {
        *guard = Some(session);
    }
    Ok(())
}

pub fn clear_stored_session() -> Result<(), String> {
    ensure_session_loaded();
    let path = auth_file_path();
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    if let Ok(mut guard) = SESSION_CACHE.write() {
        *guard = None;
    }
    if let Ok(mut pending) = PENDING_MOBILE_OAUTH.lock() {
        *pending = None;
    }
    Ok(())
}

pub fn get_auth_status() -> GoogleAuthStatus {
    let cfg = load_oauth_config();
    let configured = is_platform_configured(&cfg);
    if let Some(session) = get_stored_session() {
        GoogleAuthStatus {
            signed_in: true,
            user: Some(session.user),
            auth_provider: Some(session.auth_provider),
            last_synced_at: session.last_synced_at,
            is_configured: configured,
            needs_reauth: session.needs_reauth,
        }
    } else {
        GoogleAuthStatus {
            signed_in: false,
            user: None,
            auth_provider: None,
            last_synced_at: None,
            is_configured: configured,
            needs_reauth: false,
        }
    }
}

pub fn update_sync_metadata(drive_file_id: Option<String>, synced_at: u64) {
    if let Some(mut session) = get_stored_session() {
        if drive_file_id.is_some() {
            session.drive_file_id = drive_file_id;
        }
        session.last_synced_at = Some(synced_at);
        session.needs_reauth = false;
        let _ = save_stored_session(session);
    }
}

pub fn mark_needs_reauth() {
    if let Some(mut session) = get_stored_session() {
        session.needs_reauth = true;
        let _ = save_stored_session(session);
    }
}

fn generate_random_b64url(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG error: {}", e))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

pub fn compute_pkce_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let digest = hasher.finalize();
    URL_SAFE_NO_PAD.encode(digest)
}

fn generate_pkce_pair() -> Result<(String, String), String> {
    let verifier = generate_random_b64url(48)?;
    let challenge = compute_pkce_challenge(&verifier);
    Ok((verifier, challenge))
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    out
}

fn url_decode(s: &str) -> String {
    let replaced = s.replace('+', " ");
    let bytes = replaced.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_query_params(query: &str) -> HashMap<String, String> {
    let clean = query.split('#').next().unwrap_or(query);
    let mut map = HashMap::new();
    for pair in clean.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(url_decode(k), url_decode(v));
        }
    }
    map
}

fn build_google_auth_url(
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> String {
    let params = [
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", GOOGLE_OAUTH_SCOPES),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
        ("access_type", "offline"),
        ("include_granted_scopes", "true"),
        ("prompt", "select_account"),
    ];
    let query: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, url_encode(v)))
        .collect();
    format!("{}?{}", GOOGLE_AUTH_ENDPOINT, query.join("&"))
}

fn build_callback_html(ok: bool, detail: &str) -> String {
    let title = if ok { "Signed in to Vibes" } else { "Sign in interrupted" };
    let subtitle = if ok {
        "You can close this browser tab and return to Vibes."
    } else {
        detail
    };
    let dot_color = if ok { "#22c55e" } else { "#ef4444" };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>{title}</title>
  <style>
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0; height: 100%; background: #000; color: #f4f4f6;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex; align-items: center; justify-content: center;
    }}
    .card {{
      text-align: center; padding: 32px 28px; max-width: 360px;
    }}
    .dot {{
      width: 10px; height: 10px; border-radius: 999px; background: {dot_color};
      margin: 0 auto 16px;
    }}
    h1 {{ font-size: 18px; font-weight: 600; margin: 0 0 8px; letter-spacing: -0.02em; }}
    p {{ font-size: 13px; color: #9ea0a8; margin: 0; line-height: 1.5; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>{title}</h1>
    <p>{subtitle}</p>
  </div>
  <script>setTimeout(function() {{ try {{ window.close(); }} catch (_) {{}} }}, 900);</script>
</body>
</html>"#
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

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default = "default_expires_in")]
    expires_in: u64,
    #[serde(default)]
    id_token: Option<String>,
}

fn default_expires_in() -> u64 {
    3600
}

#[derive(Deserialize)]
struct OAuthErrorResponse {
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_description: String,
}

fn parse_oauth_token_body(
    status: reqwest::StatusCode,
    body: &str,
    op: &str,
) -> Result<TokenResponse, String> {
    if !status.is_success() {
        if let Ok(err) = serde_json::from_str::<OAuthErrorResponse>(body) {
            let desc = if err.error_description.is_empty() {
                err.error
            } else {
                format!("{}: {}", err.error, err.error_description)
            };
            return Err(format!("{} failed ({})", op, desc));
        }
        return Err(format!("{} failed (HTTP {})", op, status));
    }

    serde_json::from_str::<TokenResponse>(body)
        .map_err(|e| format!("Invalid token JSON from Google: {}", e))
}

async fn request_desktop_worker_token(
    social_api_url: &str,
    payload: serde_json::Value,
    op: &str,
) -> Result<(reqwest::StatusCode, String), String> {
    let endpoint = format!("{}/v1/auth/google/desktop-token", social_api_url.trim_end_matches('/'));
    let resp = crate::youtube::HTTP_CLIENT
        .post(&endpoint)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("{} network error: {}", op, e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading {} response: {}", op, e))?;
    Ok((status, body))
}

async fn exchange_code_for_tokens(
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<TokenResponse, String> {
    let mut form: Vec<(&str, &str)> = vec![
        ("code", code),
        ("client_id", client_id),
        ("code_verifier", code_verifier),
        ("redirect_uri", redirect_uri),
        ("grant_type", "authorization_code"),
    ];
    if let Some(secret) = client_secret {
        if !secret.is_empty() {
            form.push(("client_secret", secret));
        }
    }

    let resp = crate::youtube::HTTP_CLIENT
        .post(GOOGLE_TOKEN_ENDPOINT)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("Token exchange network error: {}", e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading token response: {}", e))?;

    parse_oauth_token_body(status, &body, "Google token exchange")
}

async fn exchange_desktop_code_via_worker(
    social_api_url: &str,
    client_id: &str,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<TokenResponse, String> {
    let (status, body) = request_desktop_worker_token(
        social_api_url,
        serde_json::json!({
            "grantType": "authorization_code",
            "clientId": client_id,
            "code": code,
            "codeVerifier": code_verifier,
            "redirectUri": redirect_uri,
        }),
        "Token exchange",
    )
    .await?;
    parse_oauth_token_body(status, &body, "Google token exchange")
}

async fn fetch_google_userinfo(access_token: &str) -> Result<GoogleUser, String> {
    let resp = crate::youtube::HTTP_CLIENT
        .get(GOOGLE_USERINFO_ENDPOINT)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed fetching Google profile: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Google profile request failed ({})", resp.status()));
    }

    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Google profile JSON: {}", e))?;

    let sub = val
        .get("sub")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let email = val
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let name = val
        .get("name")
        .and_then(|v| v.as_str())
        .or_else(|| val.get("given_name").and_then(|v| v.as_str()))
        .unwrap_or_else(|| email.split('@').next().unwrap_or("Vibes User"))
        .to_string();
    let picture = val
        .get("picture")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if sub.is_empty() && email.is_empty() {
        return Err("Google profile did not return account identity".to_string());
    }

    Ok(GoogleUser {
        sub: if sub.is_empty() { email.clone() } else { sub },
        email,
        name,
        picture,
    })
}

pub fn decode_jwt_claims(jwt: &str) -> Option<serde_json::Value> {
    let mut parts = jwt.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let decoded = URL_SAFE_NO_PAD.decode(payload).ok()?;
    serde_json::from_slice::<serde_json::Value>(&decoded).ok()
}

pub async fn sign_in_desktop(app: AppHandle) -> Result<GoogleAuthStatus, String> {
    let cfg = load_oauth_config();
    if cfg.desktop_client_id.is_empty() {
        return Err(
            "Google Desktop OAuth Client ID is not configured in src-tauri/google-oauth.json"
                .to_string(),
        );
    }

    // Cancel any prior in-flight browser sign-in listener cleanly
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    if let Ok(mut guard) = DESKTOP_CANCEL_TX.lock() {
        if let Some(prev) = guard.take() {
            let _ = prev.send(());
        }
        *guard = Some(cancel_tx);
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed starting local sign-in listener: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading listener port: {}", e))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{}/callback", port);

    let (code_verifier, code_challenge) = generate_pkce_pair()?;
    let state = generate_random_b64url(24)?;
    let auth_url = build_google_auth_url(
        &cfg.desktop_client_id,
        &redirect_uri,
        &state,
        &code_challenge,
    );

    // Open the user's last / default system browser
    app.opener()
        .open_url(&auth_url, None::<String>)
        .map_err(|e| format!("Could not open browser for Google sign-in: {}", e))?;

    let deadline = tokio::time::sleep(Duration::from_secs(180));
    tokio::pin!(deadline);

    let auth_code: String = loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                return Err("Sign-in replaced by a newer request".to_string());
            }
            _ = &mut deadline => {
                return Err("Sign-in timed out waiting for browser".to_string());
            }
            accept_res = listener.accept() => {
                let (mut stream, _) = accept_res
                    .map_err(|e| format!("Browser callback accept error: {}", e))?;

                let mut buf = [0u8; 8192];
                let n = match stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => continue,
                };

                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");
                let target = first_line.split_whitespace().nth(1).unwrap_or("/");

                if !target.starts_with("/callback") {
                    let _ = stream
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    continue;
                }

                let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
                let params = parse_query_params(query);

                if let Some(err) = params.get("error") {
                    let msg = params
                        .get("error_description")
                        .cloned()
                        .unwrap_or_else(|| err.clone());
                    write_http_response(&mut stream, "400 Bad Request", &build_callback_html(false, &msg)).await;
                    focus_main_window(&app);
                    if err == "access_denied" {
                        return Err("cancelled".to_string());
                    }
                    return Err(format!("Google sign-in declined: {}", msg));
                }

                let returned_state = params.get("state").map(String::as_str).unwrap_or("");
                if returned_state != state {
                    write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        &build_callback_html(false, "State verification failed."),
                    )
                    .await;
                    return Err("Invalid OAuth state parameter".to_string());
                }

                let Some(code) = params.get("code").cloned() else {
                    write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        &build_callback_html(false, "Missing authorization code."),
                    )
                    .await;
                    return Err("Missing authorization code from Google".to_string());
                };

                write_http_response(
                    &mut stream,
                    "200 OK",
                    &build_callback_html(true, ""),
                )
                .await;
                break code;
            }
        }
    };

    if let Ok(mut guard) = DESKTOP_CANCEL_TX.lock() {
        *guard = None;
    }

    focus_main_window(&app);

    let secret = if cfg.desktop_client_secret.is_empty() {
        None
    } else {
        Some(cfg.desktop_client_secret.as_str())
    };
    let tokens = if secret.is_some() || cfg.social_api_url.is_empty() {
        exchange_code_for_tokens(
            &cfg.desktop_client_id,
            secret,
            &auth_code,
            &code_verifier,
            &redirect_uri,
        )
        .await?
    } else {
        exchange_desktop_code_via_worker(
            &cfg.social_api_url,
            &cfg.desktop_client_id,
            &auth_code,
            &code_verifier,
            &redirect_uri,
        )
        .await?
    };

    let user = fetch_google_userinfo(&tokens.access_token).await?;
    let prev = get_stored_session();
    let preserved_refresh = preserve_refresh_token(prev.as_ref(), &user.sub, tokens.refresh_token);
    let (last_synced_at, drive_file_id) = preserve_sync_meta(prev.as_ref(), &user.sub);

    let session = StoredGoogleSession {
        user,
        access_token: tokens.access_token,
        refresh_token: preserved_refresh,
        id_token: tokens.id_token,
        expires_at: now_secs() + tokens.expires_in,
        auth_provider: "desktop".to_string(),
        last_synced_at,
        drive_file_id,
        needs_reauth: false,
    };

    save_stored_session(session)?;
    let status = get_auth_status();
    let _ = app.emit("google-auth-updated", &status);
    Ok(status)
}

fn preserve_refresh_token(
    prev: Option<&StoredGoogleSession>,
    user_sub: &str,
    fresh: Option<String>,
) -> Option<String> {
    fresh.or_else(|| {
        prev.filter(|s| s.user.sub == user_sub)
            .and_then(|s| s.refresh_token.clone())
    })
}

fn preserve_sync_meta(
    prev: Option<&StoredGoogleSession>,
    user_sub: &str,
) -> (Option<u64>, Option<String>) {
    match prev.filter(|s| s.user.sub == user_sub) {
        Some(s) => (s.last_synced_at, s.drive_file_id.clone()),
        None => (None, None),
    }
}

fn focus_main_window(app: &AppHandle) {
    #[cfg(desktop)]
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
    #[cfg(not(desktop))]
    let _ = app;
}

pub fn prepare_mobile_oauth(platform: &str) -> Result<MobileOAuthPrep, String> {
    let cfg = load_oauth_config();
    let is_ios = platform.eq_ignore_ascii_case("ios");

    let client_id = if is_ios {
        cfg.ios_client_id.clone()
    } else {
        cfg.android_client_id.clone()
    };

    let (auth_url, callback_scheme, state) = if !client_id.is_empty() {
        let scheme = reversed_google_scheme(&client_id);
        let redirect_uri = format!("{}:/oauth2redirect", scheme);
        let (verifier, challenge) = generate_pkce_pair()?;
        let st = generate_random_b64url(24)?;
        let url = build_google_auth_url(&client_id, &redirect_uri, &st, &challenge);

        if let Ok(mut pending) = PENDING_MOBILE_OAUTH.lock() {
            *pending = Some(PendingMobileOAuth {
                state: st.clone(),
                code_verifier: verifier,
                client_id: client_id.clone(),
                redirect_uri,
                provider: if is_ios {
                    "ios_auth_session".to_string()
                } else {
                    "android_browser".to_string()
                },
            });
        }
        (url, scheme, st)
    } else {
        (String::new(), String::new(), String::new())
    };

    let configured = if is_ios {
        !cfg.ios_client_id.is_empty()
    } else {
        !cfg.web_client_id.is_empty() || !cfg.android_client_id.is_empty()
    };

    Ok(MobileOAuthPrep {
        is_configured: configured,
        web_client_id: cfg.web_client_id,
        android_client_id: cfg.android_client_id,
        ios_client_id: cfg.ios_client_id,
        auth_url,
        callback_scheme,
        state,
    })
}

pub async fn complete_mobile_oauth(
    app: AppHandle,
    callback_url: String,
) -> Result<GoogleAuthStatus, String> {
    let pending = PENDING_MOBILE_OAUTH
        .lock()
        .ok()
        .and_then(|mut g| g.take())
        .ok_or_else(|| "No pending mobile sign-in session".to_string())?;

    let query = callback_url
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("");
    let params = parse_query_params(query);

    if let Some(err) = params.get("error") {
        if err == "access_denied" {
            return Err("cancelled".to_string());
        }
        let msg = params
            .get("error_description")
            .cloned()
            .unwrap_or_else(|| err.clone());
        return Err(format!("Google sign-in failed: {}", msg));
    }

    let returned_state = params.get("state").map(String::as_str).unwrap_or("");
    if returned_state != pending.state {
        return Err("Invalid OAuth state in mobile callback".to_string());
    }

    let code = params
        .get("code")
        .cloned()
        .ok_or_else(|| "Missing authorization code in callback".to_string())?;

    let tokens = exchange_code_for_tokens(
        &pending.client_id,
        None,
        &code,
        &pending.code_verifier,
        &pending.redirect_uri,
    )
    .await?;

    let mut user = fetch_google_userinfo(&tokens.access_token).await?;
    if user.sub.is_empty() {
        if let Some(id_tok) = tokens.id_token.as_deref() {
            if let Some(claims) = decode_jwt_claims(id_tok) {
                if let Some(s) = claims.get("sub").and_then(|v| v.as_str()) {
                    user.sub = s.to_string();
                }
            }
        }
    }

    let prev = get_stored_session();
    let preserved_refresh = preserve_refresh_token(prev.as_ref(), &user.sub, tokens.refresh_token);
    let (last_synced_at, drive_file_id) = preserve_sync_meta(prev.as_ref(), &user.sub);

    let session = StoredGoogleSession {
        user,
        access_token: tokens.access_token,
        refresh_token: preserved_refresh,
        id_token: tokens.id_token,
        expires_at: now_secs() + tokens.expires_in,
        auth_provider: pending.provider,
        last_synced_at,
        drive_file_id,
        needs_reauth: false,
    };

    save_stored_session(session)?;
    let status = get_auth_status();
    let _ = app.emit("google-auth-updated", &status);
    Ok(status)
}

pub async fn save_android_native_auth(
    app: AppHandle,
    id_token: String,
    access_token: String,
    expires_in_secs: Option<u64>,
    email: String,
    name: String,
    picture: String,
) -> Result<GoogleAuthStatus, String> {
    if access_token.trim().is_empty() {
        return Err("Google Drive authorization token was not returned".to_string());
    }

    let claims = decode_jwt_claims(&id_token);
    let claim_str = |k: &str| -> String {
        claims
            .as_ref()
            .and_then(|c| c.get(k))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };

    let mut resolved_sub = claim_str("sub");
    let mut resolved_email = if !email.trim().is_empty() {
        email.trim().to_string()
    } else {
        claim_str("email")
    };
    let mut resolved_name = if !name.trim().is_empty() {
        name.trim().to_string()
    } else {
        claim_str("name")
    };
    let mut resolved_picture = if !picture.trim().is_empty() {
        picture.trim().to_string()
    } else {
        claim_str("picture")
    };

    if resolved_sub.is_empty() || resolved_email.is_empty() || resolved_name.is_empty() {
        if let Ok(info) = fetch_google_userinfo(&access_token).await {
            if resolved_sub.is_empty() {
                resolved_sub = info.sub;
            }
            if resolved_email.is_empty() {
                resolved_email = info.email;
            }
            if resolved_name.is_empty() {
                resolved_name = info.name;
            }
            if resolved_picture.is_empty() {
                resolved_picture = info.picture;
            }
        }
    }

    if resolved_sub.is_empty() {
        resolved_sub = resolved_email.clone();
    }
    if resolved_name.is_empty() {
        resolved_name = resolved_email
            .split('@')
            .next()
            .unwrap_or("Vibes User")
            .to_string();
    }

    let prev = get_stored_session();
    let (last_synced_at, drive_file_id) = preserve_sync_meta(prev.as_ref(), &resolved_sub);

    let clean_id_token = if id_token.trim().is_empty() {
        None
    } else {
        Some(id_token)
    };

    let session = StoredGoogleSession {
        user: GoogleUser {
            sub: resolved_sub,
            email: resolved_email,
            name: resolved_name,
            picture: resolved_picture,
        },
        access_token,
        refresh_token: None,
        id_token: clean_id_token,
        expires_at: now_secs() + expires_in_secs.unwrap_or(3300),
        auth_provider: "android_native".to_string(),
        last_synced_at,
        drive_file_id,
        needs_reauth: false,
    };

    save_stored_session(session)?;
    let status = get_auth_status();
    let _ = app.emit("google-auth-updated", &status);
    Ok(status)
}

pub fn update_access_token(
    app: &AppHandle,
    access_token: String,
    expires_in_secs: Option<u64>,
) -> Result<GoogleAuthStatus, String> {
    let mut session = get_stored_session().ok_or_else(|| "Not signed in".to_string())?;
    session.access_token = access_token;
    session.expires_at = now_secs() + expires_in_secs.unwrap_or(3300);
    session.needs_reauth = false;
    save_stored_session(session)?;
    let status = get_auth_status();
    let _ = app.emit("google-auth-updated", &status);
    Ok(status)
}

pub async fn get_valid_access_token(force_refresh: bool) -> Result<String, String> {
    let mut session = get_stored_session().ok_or_else(|| "Not signed in".to_string())?;

    if !force_refresh && !session.access_token.is_empty() && now_secs() + 90 < session.expires_at {
        return Ok(session.access_token);
    }

    if session.auth_provider == "android_native" {
        return Err("NEEDS_ANDROID_SILENT_REFRESH".to_string());
    }

    let Some(refresh_token) = session.refresh_token.clone() else {
        session.needs_reauth = true;
        let _ = save_stored_session(session);
        return Err("Session expired. Please sign in again.".to_string());
    };

    let cfg = load_oauth_config();
    let (client_id, client_secret) = match session.auth_provider.as_str() {
        "ios_auth_session" => (cfg.ios_client_id.as_str(), None),
        "android_browser" => (cfg.android_client_id.as_str(), None),
        _ => (
            cfg.desktop_client_id.as_str(),
            if cfg.desktop_client_secret.is_empty() {
                None
            } else {
                Some(cfg.desktop_client_secret.as_str())
            },
        ),
    };

    if client_id.is_empty() {
        return Err("Google OAuth Client ID is not configured".to_string());
    }

    let is_desktop_provider =
        session.auth_provider != "ios_auth_session" && session.auth_provider != "android_browser";
    let (status, body) = if is_desktop_provider && client_secret.is_none() && !cfg.social_api_url.is_empty() {
        request_desktop_worker_token(
            &cfg.social_api_url,
            serde_json::json!({
                "grantType": "refresh_token",
                "clientId": client_id,
                "refreshToken": &refresh_token,
            }),
            "Token refresh",
        )
        .await?
    } else {
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("refresh_token", &refresh_token),
            ("grant_type", "refresh_token"),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }

        let resp = crate::youtube::HTTP_CLIENT
            .post(GOOGLE_TOKEN_ENDPOINT)
            .form(&form)
            .send()
            .await
            .map_err(|e| format!("Token refresh network error: {}", e))?;

        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("Failed reading token refresh response: {}", e))?;
        (status, body)
    };

    if !status.is_success() {
        if status.as_u16() == 400 || status.as_u16() == 401 {
            session.needs_reauth = true;
            let _ = save_stored_session(session);
        }
        return Err(format!("Google token refresh failed ({})", status));
    }

    let refreshed: TokenResponse = serde_json::from_str(&body)
        .map_err(|e| format!("Invalid refresh JSON: {}", e))?;

    session.access_token = refreshed.access_token.clone();
    session.expires_at = now_secs() + refreshed.expires_in;
    if let Some(new_id) = refreshed.id_token {
        session.id_token = Some(new_id);
    }
    if let Some(new_rt) = refreshed.refresh_token {
        session.refresh_token = Some(new_rt);
    }
    session.needs_reauth = false;
    save_stored_session(session)?;

    Ok(refreshed.access_token)
}

pub async fn get_google_auth_proof() -> Result<GoogleAuthProof, String> {
    let access_token = get_valid_access_token(false).await?;
    let id_token = get_stored_session().and_then(|s| s.id_token);
    Ok(GoogleAuthProof {
        access_token,
        id_token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pkce_challenge_and_scheme() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            compute_pkce_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(
            reversed_google_scheme("12345-xyz.apps.googleusercontent.com"),
            "com.googleusercontent.apps.12345-xyz"
        );
    }

    #[test]
    fn test_parse_query_params() {
        let params = parse_query_params("code=abc%2F123&state=hello+world&scope=a%20b");
        assert_eq!(params.get("code").map(String::as_str), Some("abc/123"));
        assert_eq!(
            params.get("state").map(String::as_str),
            Some("hello world")
        );
        assert_eq!(params.get("scope").map(String::as_str), Some("a b"));
    }
}
