use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscordActivityPayload {
    pub enabled: bool,
    pub client_id: Option<String>,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub thumb_url: Option<String>,
    pub is_playing: bool,
    pub elapsed_secs: f64,
    pub duration_secs: f64,
    pub jam_code: Option<String>,
    pub jam_url: Option<String>,
    pub peer_count: Option<u32>,
    pub app_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscordRpcStatus {
    pub supported: bool,
    pub connected: bool,
    pub configured: bool,
    pub message: String,
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
mod desktop {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::{LazyLock, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    const OP_HANDSHAKE: u32 = 0;
    const OP_FRAME: u32 = 1;

    struct RpcState {
        stream: Option<IpcStream>,
        connected_client_id: String,
        last_nonce: u64,
    }

    enum IpcStream {
        #[cfg(target_os = "windows")]
        Pipe(std::fs::File),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Unix(std::os::unix::net::UnixStream),
    }

    impl IpcStream {
        fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
            match self {
                #[cfg(target_os = "windows")]
                IpcStream::Pipe(f) => f.write_all(buf),
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                IpcStream::Unix(s) => s.write_all(buf),
            }
        }

        fn flush(&mut self) -> std::io::Result<()> {
            match self {
                #[cfg(target_os = "windows")]
                IpcStream::Pipe(f) => f.flush(),
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                IpcStream::Unix(s) => s.flush(),
            }
        }

        fn read_exact(&mut self, buf: &mut [u8]) -> std::io::Result<()> {
            match self {
                #[cfg(target_os = "windows")]
                IpcStream::Pipe(f) => f.read_exact(buf),
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                IpcStream::Unix(s) => s.read_exact(buf),
            }
        }
    }

    static RPC_STATE: LazyLock<Mutex<RpcState>> = LazyLock::new(|| {
        Mutex::new(RpcState {
            stream: None,
            connected_client_id: String::new(),
            last_nonce: 0,
        })
    });

    pub(super) fn encode_ipc_frame(opcode: u32, payload: &Value) -> Vec<u8> {
        let body = payload.to_string();
        let bytes = body.as_bytes();
        let mut frame = Vec::with_capacity(8 + bytes.len());
        frame.extend_from_slice(&opcode.to_le_bytes());
        frame.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        frame.extend_from_slice(bytes);
        frame
    }

    fn read_ipc_frame(stream: &mut IpcStream) -> std::io::Result<(u32, String)> {
        let mut header = [0u8; 8];
        stream.read_exact(&mut header)?;
        let op = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        if len > 256 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Discord IPC frame too large",
            ));
        }
        let mut data = vec![0u8; len];
        stream.read_exact(&mut data)?;
        Ok((op, String::from_utf8_lossy(&data).to_string()))
    }

    fn send_and_recv(stream: &mut IpcStream, opcode: u32, payload: &Value) -> std::io::Result<(u32, String)> {
        let frame = encode_ipc_frame(opcode, payload);
        stream.write_all(&frame)?;
        stream.flush()?;
        read_ipc_frame(stream)
    }

    fn open_ipc_socket() -> Option<IpcStream> {
        #[cfg(target_os = "windows")]
        {
            for i in 0..10 {
                let path = format!(r"\\.\pipe\discord-ipc-{}", i);
                if let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&path) {
                    return Some(IpcStream::Pipe(file));
                }
            }
            None
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let mut dirs: Vec<String> = Vec::new();
            for var in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
                if let Ok(val) = std::env::var(var) {
                    let clean = val.trim().trim_end_matches('/').to_string();
                    if !clean.is_empty() && !dirs.contains(&clean) {
                        dirs.push(clean);
                    }
                }
            }
            if !dirs.iter().any(|d| d == "/tmp") {
                dirs.push("/tmp".to_string());
            }
            for dir in dirs {
                for i in 0..10 {
                    let path = format!("{}/discord-ipc-{}", dir, i);
                    if let Ok(sock) = std::os::unix::net::UnixStream::connect(&path) {
                        let _ = sock.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                        let _ = sock.set_write_timeout(Some(std::time::Duration::from_secs(2)));
                        return Some(IpcStream::Unix(sock));
                    }
                }
            }
            None
        }
    }

    pub(super) const DEFAULT_DISCORD_CLIENT_ID: &str = "1582293948750106697";

    pub(super) fn resolve_client_id(override_id: Option<&str>) -> String {
        if let Some(raw) = override_id {
            let trimmed = raw.trim();
            if trimmed.len() >= 16 && trimmed.chars().all(|c| c.is_ascii_digit()) {
                return trimmed.to_string();
            }
        }
        if let Ok(env_id) = std::env::var("VIBES_DISCORD_CLIENT_ID") {
            let trimmed = env_id.trim();
            if trimmed.len() >= 16 && trimmed.chars().all(|c| c.is_ascii_digit()) {
                return trimmed.to_string();
            }
        }
        if let Some(compiled) = option_env!("VIBES_DISCORD_CLIENT_ID") {
            let trimmed = compiled.trim();
            if trimmed.len() >= 16 && trimmed.chars().all(|c| c.is_ascii_digit()) {
                return trimmed.to_string();
            }
        }
        DEFAULT_DISCORD_CLIENT_ID.to_string()
    }

    pub(super) fn build_activity_json(payload: &DiscordActivityPayload) -> Option<Value> {
        let title = payload.title.trim();
        if !payload.enabled || title.is_empty() {
            return None;
        }
        let artist = payload.artist.trim();
        let details = if title.chars().count() < 2 {
            format!("{} ", title)
        } else {
            title.chars().take(120).collect()
        };
        let state_text = if let Some(ref code) = payload.jam_code {
            let clean_code = code.trim().to_uppercase();
            if !clean_code.is_empty() {
                let count = payload.peer_count.unwrap_or(1);
                format!(
                    "{} · Jam {} ({})",
                    if artist.is_empty() { "Listening" } else { artist },
                    clean_code,
                    count
                )
            } else if artist.is_empty() {
                "Listening on Vibes".to_string()
            } else {
                format!("by {}", artist)
            }
        } else if artist.is_empty() {
            "Listening on Vibes".to_string()
        } else {
            format!("by {}", artist)
        };
        let state_clamped: String = state_text.chars().take(120).collect();

        let mut activity = json!({
            "type": 2, // Listening
            "details": details,
            "state": state_clamped,
            "instance": false
        });

        let now_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        if payload.is_playing && payload.duration_secs > 1.0 && now_sec > 0 {
            let elapsed = payload.elapsed_secs.max(0.0).min(payload.duration_secs) as i64;
            let start = now_sec - elapsed;
            let end = start + (payload.duration_secs as i64);
            activity["timestamps"] = json!({
                "start": start,
                "end": end
            });
        }

        let mut assets = serde_json::Map::new();
        if let Some(ref thumb) = payload.thumb_url {
            let clean = thumb.trim();
            if clean.starts_with("https://") || clean.starts_with("http://") {
                assets.insert("large_image".to_string(), json!(clean));
            }
        }
        assets.insert(
            "large_text".to_string(),
            json!(
                payload
                    .album
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Vibes Music")
            ),
        );
        activity["assets"] = Value::Object(assets);

        let mut buttons: Vec<Value> = Vec::new();
        if let Some(ref jam_url) = payload.jam_url {
            let clean = jam_url.trim();
            if clean.starts_with("https://") || clean.starts_with("http://") {
                buttons.push(json!({ "label": "Join Live Jam", "url": clean }));
            }
        }
        if let Some(ref app_url) = payload.app_url {
            let clean = app_url.trim();
            if clean.starts_with("https://") || clean.starts_with("http://") {
                buttons.push(json!({ "label": "Get Vibes", "url": clean }));
            }
        }
        if !buttons.is_empty() {
            buttons.truncate(2);
            activity["buttons"] = Value::Array(buttons);
        }

        Some(activity)
    }

    pub fn clear_presence() -> DiscordRpcStatus {
        let mut guard = match RPC_STATE.lock() {
            Ok(g) => g,
            Err(_) => {
                return DiscordRpcStatus {
                    supported: true,
                    connected: false,
                    configured: false,
                    message: "Lock error".to_string(),
                };
            }
        };
        if let Some(mut stream) = guard.stream.take() {
            guard.last_nonce += 1;
            let cmd = json!({
                "cmd": "SET_ACTIVITY",
                "args": { "pid": std::process::id(), "activity": Value::Null },
                "nonce": format!("vibes-clear-{}", guard.last_nonce)
            });
            let _ = send_and_recv(&mut stream, OP_FRAME, &cmd);
        }
        guard.connected_client_id.clear();
        DiscordRpcStatus {
            supported: true,
            connected: false,
            configured: true,
            message: "Cleared".to_string(),
        }
    }

    pub fn update_presence(payload: DiscordActivityPayload) -> DiscordRpcStatus {
        let client_id = resolve_client_id(payload.client_id.as_deref());
        if client_id.is_empty() {
            return DiscordRpcStatus {
                supported: true,
                connected: false,
                configured: false,
                message: "Add a Discord Application ID to enable Rich Presence".to_string(),
            };
        }

        if !payload.enabled || payload.title.trim().is_empty() {
            return clear_presence();
        }

        let Some(activity) = build_activity_json(&payload) else {
            return clear_presence();
        };

        let mut guard = match RPC_STATE.lock() {
            Ok(g) => g,
            Err(_) => {
                return DiscordRpcStatus {
                    supported: true,
                    connected: false,
                    configured: true,
                    message: "Lock error".to_string(),
                };
            }
        };

        if guard.stream.is_none() || guard.connected_client_id != client_id {
            guard.stream = None;
            let Some(mut stream) = open_ipc_socket() else {
                return DiscordRpcStatus {
                    supported: true,
                    connected: false,
                    configured: true,
                    message: "Discord desktop app not running".to_string(),
                };
            };
            let handshake = json!({ "v": 1, "client_id": client_id });
            if send_and_recv(&mut stream, OP_HANDSHAKE, &handshake).is_err() {
                return DiscordRpcStatus {
                    supported: true,
                    connected: false,
                    configured: true,
                    message: "Discord handshake failed".to_string(),
                };
            }
            guard.connected_client_id = client_id.clone();
            guard.stream = Some(stream);
        }

        guard.last_nonce += 1;
        let nonce = format!("vibes-{}", guard.last_nonce);
        let cmd = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": activity
            },
            "nonce": nonce
        });

        let send_ok = if let Some(ref mut stream) = guard.stream {
            send_and_recv(stream, OP_FRAME, &cmd).is_ok()
        } else {
            false
        };

        if !send_ok {
            guard.stream = None;
            guard.connected_client_id.clear();
            return DiscordRpcStatus {
                supported: true,
                connected: false,
                configured: true,
                message: "Discord connection lost".to_string(),
            };
        }

        DiscordRpcStatus {
            supported: true,
            connected: true,
            configured: true,
            message: "Connected to Discord".to_string(),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn test_encode_ipc_frame_header_and_json() {
            let payload = json!({"v": 1, "client_id": "123456789012345678"});
            let frame = encode_ipc_frame(OP_HANDSHAKE, &payload);
            let op = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            let len = u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]) as usize;
            assert_eq!(op, OP_HANDSHAKE);
            assert_eq!(len, frame.len() - 8);
            let decoded: Value = serde_json::from_slice(&frame[8..]).expect("valid json");
            assert_eq!(decoded["v"], 1);
        }

        #[test]
        fn test_build_activity_json_with_jam_and_buttons() {
            let p = DiscordActivityPayload {
                enabled: true,
                client_id: Some("123456789012345678".to_string()),
                title: "Starboy".to_string(),
                artist: "The Weeknd".to_string(),
                album: Some("Starboy".to_string()),
                thumb_url: Some("https://i.ytimg.com/vi/abc/hqdefault.jpg".to_string()),
                is_playing: true,
                elapsed_secs: 42.0,
                duration_secs: 230.0,
                jam_code: Some("abcd12".to_string()),
                jam_url: Some("https://vibes-social.vibes-music.workers.dev/jam/ABCD12".to_string()),
                peer_count: Some(3),
                app_url: Some("https://github.com/UnityNimit/Vibes".to_string()),
            };
            let act = build_activity_json(&p).expect("activity should build");
            assert_eq!(act["type"], 2);
            assert_eq!(act["details"], "Starboy");
            assert_eq!(act["state"], "The Weeknd · Jam ABCD12 (3)");
            assert_eq!(act["buttons"].as_array().unwrap().len(), 2);
            assert!(act["timestamps"]["start"].as_i64().is_some());
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn update_presence(payload: DiscordActivityPayload) -> DiscordRpcStatus {
    desktop::update_presence(payload)
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub fn clear_presence() -> DiscordRpcStatus {
    desktop::clear_presence()
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn update_presence(_payload: DiscordActivityPayload) -> DiscordRpcStatus {
    DiscordRpcStatus {
        supported: false,
        connected: false,
        configured: false,
        message: "Discord Rich Presence is desktop-only".to_string(),
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn clear_presence() -> DiscordRpcStatus {
    DiscordRpcStatus {
        supported: false,
        connected: false,
        configured: false,
        message: "Discord Rich Presence is desktop-only".to_string(),
    }
}
