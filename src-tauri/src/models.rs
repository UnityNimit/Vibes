use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Song {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub duration: String,
    #[serde(default)]
    pub thumb: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchPage {
    pub songs: Vec<Song>,
    pub continuation_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamResult {
    pub url: String,
    pub is_cached: bool,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LyricsResult {
    pub synced: Option<String>,
    pub plain: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheItem {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: String,
    pub thumb: String,
    #[serde(default)]
    pub local_thumb: Option<String>,
    pub file_size_bytes: u64,
    pub cached_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheStats {
    pub total_songs: usize,
    pub total_size_mb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    pub songs: Vec<Song>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleUser {
    pub sub: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub picture: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleAuthStatus {
    pub signed_in: bool,
    pub user: Option<GoogleUser>,
    pub auth_provider: Option<String>,
    pub last_synced_at: Option<u64>,
    pub is_configured: bool,
    pub needs_reauth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleAuthProof {
    pub access_token: String,
    pub id_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MobileOAuthPrep {
    pub is_configured: bool,
    pub web_client_id: String,
    pub android_client_id: String,
    pub ios_client_id: String,
    pub auth_url: String,
    pub callback_scheme: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMergeOutcome {
    pub liked_songs: Vec<Song>,
    pub playlists: Vec<Playlist>,
    pub taste_profile_json: serde_json::Value,
    pub synced_at: u64,
    pub changed_local: bool,
    pub changed_remote: bool,
}
