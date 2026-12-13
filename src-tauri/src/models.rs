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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    pub songs: Vec<Song>,
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browse_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_thumb: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PinnedArtist {
    pub browse_id: String,
    pub name: String,
    #[serde(default)]
    pub thumb: String,
    #[serde(default)]
    pub subscribers: String,
    #[serde(default)]
    pub pinned_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArtistPreview {
    pub browse_id: String,
    pub name: String,
    pub thumb: String,
    pub subtitle: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AlbumPreview {
    pub browse_id: String,
    pub title: String,
    pub artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<String>,
    pub year: String,
    pub thumb: String,
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PlaylistPreview {
    pub browse_id: String,
    pub title: String,
    pub subtitle: String,
    pub thumb: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TopSearchResult {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub thumb: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub song: Option<Song>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RichSearchResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_result: Option<TopSearchResult>,
    pub songs: Vec<Song>,
    pub artists: Vec<ArtistPreview>,
    pub albums: Vec<AlbumPreview>,
    pub playlists: Vec<PlaylistPreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub songs_continuation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artists_continuation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub albums_continuation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlists_continuation: Option<String>,
    pub scope: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArtistDetail {
    pub browse_id: String,
    pub name: String,
    pub description: String,
    pub thumb: String,
    pub subscribers: String,
    pub monthly_listeners: String,
    pub top_songs: Vec<Song>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_songs_browse_id: Option<String>,
    pub albums: Vec<AlbumPreview>,
    pub singles: Vec<AlbumPreview>,
    pub featured_on: Vec<PlaylistPreview>,
    pub similar_artists: Vec<ArtistPreview>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AlbumDetail {
    pub browse_id: String,
    pub title: String,
    pub artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<String>,
    pub year: String,
    pub kind: String,
    pub track_count_text: String,
    pub duration_text: String,
    pub description: String,
    pub thumb: String,
    pub tracks: Vec<Song>,
    pub other_versions: Vec<AlbumPreview>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PlaylistDetail {
    pub browse_id: String,
    pub title: String,
    pub author: String,
    pub subtitle: String,
    pub description: String,
    pub thumb: String,
    pub tracks: Vec<Song>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_token: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SongVideoHighlight {
    pub song_id: String,
    pub video_id: String,
    pub stream_url: String,
    pub start_secs: f64,
    pub end_secs: f64,
    pub duration_secs: f64,
    pub width: u32,
    pub height: u32,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MoodCategory {
    pub title: String,
    pub params: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_hex: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CuratedPlaylistsShelf {
    pub title: String,
    pub playlists: Vec<PlaylistPreview>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CuratedPlaylistsPage {
    pub selected_title: String,
    pub selected_params: String,
    pub moods: Vec<MoodCategory>,
    pub shelves: Vec<CuratedPlaylistsShelf>,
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
    #[serde(default)]
    pub pinned_artists: Vec<PinnedArtist>,
    pub taste_profile_json: serde_json::Value,
    pub synced_at: u64,
    pub changed_local: bool,
    pub changed_remote: bool,
}
