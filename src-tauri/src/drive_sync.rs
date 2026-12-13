use crate::auth;
use crate::library::{self, SyncMetadata};
use crate::models::{PinnedArtist, Playlist, Song, SyncMergeOutcome};
use crate::youtube::HTTP_CLIENT;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex as AsyncMutex;

const SYNC_SCHEMA_VERSION: u32 = 1;
const DRIVE_SYNC_FILENAME: &str = "vibes_library_sync_v1.json";
const DRIVE_FILES_API: &str = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_API: &str = "https://www.googleapis.com/upload/drive/v3/files";
const MAX_HISTORY_ITEMS: usize = 250;
const MAX_PLAYCOUNT_ENTRIES: usize = 400;
const MAX_ARTIST_AFFINITIES: usize = 250;
const MAX_RECENT_SEARCHES: usize = 20;
const MAX_USAGE_DAYS: usize = 1825;

static SYNC_MUTEX: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasteHistoryItem {
    pub song: Song,
    #[serde(default)]
    pub played_at: u64,
    #[serde(default)]
    pub play_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasteArtistAffinity {
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub score: f64,
    #[serde(default)]
    pub play_count: i64,
    #[serde(default)]
    pub like_count: i64,
    #[serde(default)]
    pub last_interacted: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasteProfilePayload {
    #[serde(default)]
    pub history: Vec<TasteHistoryItem>,
    #[serde(default)]
    pub play_counts: HashMap<String, u64>,
    #[serde(default)]
    pub artist_affinities: HashMap<String, TasteArtistAffinity>,
    #[serde(default)]
    pub recent_searches: Vec<String>,
    #[serde(default)]
    pub daily_usage_devices: HashMap<String, HashMap<String, u64>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DriveSyncSnapshot {
    #[serde(default)]
    pub schema_version: u32,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub liked_songs: Vec<Song>,
    #[serde(default)]
    pub liked_timestamps: HashMap<String, u64>,
    #[serde(default)]
    pub deleted_liked: HashMap<String, u64>,
    #[serde(default)]
    pub playlists: Vec<Playlist>,
    #[serde(default)]
    pub deleted_playlists: HashMap<String, u64>,
    #[serde(default)]
    pub pinned_artists: Vec<PinnedArtist>,
    #[serde(default)]
    pub pinned_timestamps: HashMap<String, u64>,
    #[serde(default)]
    pub deleted_pinned_artists: HashMap<String, u64>,
    #[serde(default)]
    pub taste_profile: TasteProfilePayload,
}

#[derive(Debug, Deserialize)]
struct DriveFileList {
    #[serde(default)]
    files: Vec<DriveFileEntry>,
}

#[derive(Debug, Deserialize)]
struct DriveFileEntry {
    id: String,
}

#[derive(Debug)]
enum DriveError {
    Unauthorized,
    NotFound,
    Other(String),
}

impl DriveError {
    fn into_message(self) -> String {
        match self {
            DriveError::Unauthorized => "Google Drive authorization expired".to_string(),
            DriveError::NotFound => "Remote sync file not found".to_string(),
            DriveError::Other(msg) => msg,
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn parse_taste_profile(val: serde_json::Value) -> TasteProfilePayload {
    serde_json::from_value(val).unwrap_or_default()
}

/// Merges local and remote taste profiles monotonically while respecting size caps.
pub fn merge_taste_profiles(
    local: &TasteProfilePayload,
    remote: &TasteProfilePayload,
) -> TasteProfilePayload {
    // 1. Play counts: take max count per song
    let mut play_counts: HashMap<String, u64> = local.play_counts.clone();
    for (id, &count) in &remote.play_counts {
        play_counts
            .entry(id.clone())
            .and_modify(|c| *c = (*c).max(count))
            .or_insert(count);
    }

    // 2. History: dedupe by song id, keep latest played_at and max play_count
    let mut history_map: HashMap<String, TasteHistoryItem> = HashMap::new();
    for item in local.history.iter().chain(remote.history.iter()) {
        if item.song.id.is_empty() {
            continue;
        }
        let max_count = play_counts
            .get(&item.song.id)
            .copied()
            .unwrap_or(item.play_count)
            .max(item.play_count);

        history_map
            .entry(item.song.id.clone())
            .and_modify(|existing| {
                if item.played_at > existing.played_at {
                    existing.song = item.song.clone();
                    existing.played_at = item.played_at;
                }
                existing.play_count = existing.play_count.max(max_count);
            })
            .or_insert_with(|| TasteHistoryItem {
                song: item.song.clone(),
                played_at: item.played_at,
                play_count: max_count,
            });
    }

    let mut history: Vec<TasteHistoryItem> = history_map.into_values().collect();
    history.sort_by(|a, b| {
        b.played_at
            .cmp(&a.played_at)
            .then_with(|| a.song.id.cmp(&b.song.id))
    });
    history.truncate(MAX_HISTORY_ITEMS);

    // Prune play_counts symmetrically using history retention rules
    if play_counts.len() > MAX_PLAYCOUNT_ENTRIES {
        let keep_ids: HashSet<String> = history.iter().map(|h| h.song.id.clone()).collect();
        let mut kept: Vec<(String, u64)> = play_counts
            .into_iter()
            .filter(|(id, c)| keep_ids.contains(id) || *c >= 2)
            .collect();
        if kept.len() > MAX_PLAYCOUNT_ENTRIES {
            kept.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            kept.truncate(MAX_PLAYCOUNT_ENTRIES);
        }
        play_counts = kept.into_iter().collect();
    }

    // 3. Artist affinities: preserve latest artist name/interaction + max play metrics
    let mut affinities: HashMap<String, TasteArtistAffinity> = local.artist_affinities.clone();
    for (key, rem) in &remote.artist_affinities {
        affinities
            .entry(key.clone())
            .and_modify(|loc| {
                let rem_newer = rem.last_interacted > loc.last_interacted;
                if rem_newer {
                    loc.artist = rem.artist.clone();
                    loc.like_count = rem.like_count;
                }
                loc.score = loc.score.max(rem.score);
                loc.play_count = loc.play_count.max(rem.play_count);
                loc.last_interacted = loc.last_interacted.max(rem.last_interacted);
            })
            .or_insert_with(|| rem.clone());
    }

    if affinities.len() > MAX_ARTIST_AFFINITIES {
        let mut entries: Vec<(String, TasteArtistAffinity)> = affinities.into_iter().collect();
        entries.sort_by(|a, b| {
            b.1.score
                .total_cmp(&a.1.score)
                .then_with(|| b.1.last_interacted.cmp(&a.1.last_interacted))
                .then_with(|| a.0.cmp(&b.0))
        });
        entries.truncate(MAX_ARTIST_AFFINITIES);
        affinities = entries.into_iter().collect();
    }

    // 4. Recent searches: union keeping local order followed by novel remote entries
    let mut seen_queries: HashSet<String> = HashSet::new();
    let mut recent_searches = Vec::new();
    for q in local
        .recent_searches
        .iter()
        .chain(remote.recent_searches.iter())
    {
        let clean = q.trim();
        if clean.len() < 2 {
            continue;
        }
        let lower = clean.to_lowercase();
        if seen_queries.insert(lower) {
            recent_searches.push(clean.to_string());
            if recent_searches.len() >= MAX_RECENT_SEARCHES {
                break;
            }
        }
    }

    // 5. Multi-device daily usage seconds (G-Counter CRDT: max per (date, device_id))
    let mut daily_usage_devices: HashMap<String, HashMap<String, u64>> = HashMap::new();
    for source in [&local.daily_usage_devices, &remote.daily_usage_devices] {
        for (date_key, dev_map) in source {
            if date_key.len() != 10 {
                continue;
            }
            let target_devs = daily_usage_devices.entry(date_key.clone()).or_default();
            for (dev_id, secs) in dev_map {
                let clean_id = dev_id.trim();
                if clean_id.len() < 3 || clean_id.len() > 48 || *secs == 0 {
                    continue;
                }
                let clamped = (*secs).min(86_400);
                target_devs
                    .entry(clean_id.to_string())
                    .and_modify(|cur| *cur = (*cur).max(clamped))
                    .or_insert(clamped);
            }
        }
    }
    if daily_usage_devices.len() > MAX_USAGE_DAYS {
        let mut keys: Vec<String> = daily_usage_devices.keys().cloned().collect();
        keys.sort_by(|a, b| b.cmp(a));
        keys.truncate(MAX_USAGE_DAYS);
        let keep_dates: HashSet<String> = keys.into_iter().collect();
        daily_usage_devices.retain(|k, _| keep_dates.contains(k));
    }

    TasteProfilePayload {
        history,
        play_counts,
        artist_affinities: affinities,
        recent_searches,
        daily_usage_devices,
    }
}

fn playlist_effective_ts(p: &Playlist) -> u64 {
    p.updated_at.max(p.created_at)
}

fn song_fingerprints(songs: &[Song]) -> Vec<&str> {
    songs.iter().map(|s| s.id.as_str()).collect()
}

fn playlists_equal(a: &[Playlist], b: &[Playlist]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(pa, pb)| {
        pa.id == pb.id
            && pa.name == pb.name
            && pa.kind == pb.kind
            && pa.browse_id == pb.browse_id
            && playlist_effective_ts(pa) == playlist_effective_ts(pb)
            && song_fingerprints(&pa.songs) == song_fingerprints(&pb.songs)
    })
}

fn pinned_fingerprints(artists: &[PinnedArtist]) -> Vec<(&str, &str, u64)> {
    artists
        .iter()
        .map(|a| (a.browse_id.as_str(), a.name.as_str(), a.pinned_at))
        .collect()
}

fn taste_equal(a: &TasteProfilePayload, b: &TasteProfilePayload) -> bool {
    let va = serde_json::to_value(a).ok();
    let vb = serde_json::to_value(b).ok();
    va == vb
}

/// Deterministic two-way merge using per-item timestamps and deletion tombstones.
pub fn merge_snapshots(
    local_liked: &[Song],
    local_playlists: &[Playlist],
    local_pinned: &[PinnedArtist],
    local_meta: &SyncMetadata,
    local_taste: &TasteProfilePayload,
    remote: Option<&DriveSyncSnapshot>,
) -> (
    DriveSyncSnapshot,
    SyncMetadata,
    bool, // changed_local
    bool, // changed_remote
) {
    let now = now_secs();
    let Some(rem) = remote else {
        let mut snapshot = DriveSyncSnapshot {
            schema_version: SYNC_SCHEMA_VERSION,
            updated_at: now,
            liked_songs: local_liked.to_vec(),
            liked_timestamps: local_meta.liked_timestamps.clone(),
            deleted_liked: local_meta.deleted_liked.clone(),
            playlists: local_playlists.to_vec(),
            deleted_playlists: local_meta.deleted_playlists.clone(),
            pinned_artists: local_pinned.to_vec(),
            pinned_timestamps: local_meta.pinned_timestamps.clone(),
            deleted_pinned_artists: local_meta.deleted_pinned_artists.clone(),
            taste_profile: local_taste.clone(),
        };
        for pl in &mut snapshot.playlists {
            if pl.updated_at == 0 {
                pl.updated_at = pl.created_at.max(now);
            }
        }
        return (snapshot, local_meta.clone(), false, true);
    };

    // --- 1. Merge Liked Songs with tombstones ---
    let local_song_map: HashMap<&str, &Song> =
        local_liked.iter().map(|s| (s.id.as_str(), s)).collect();
    let remote_song_map: HashMap<&str, &Song> =
        rem.liked_songs.iter().map(|s| (s.id.as_str(), s)).collect();

    let mut all_song_ids: HashSet<String> = HashSet::new();
    for s in local_liked {
        all_song_ids.insert(s.id.clone());
    }
    for s in &rem.liked_songs {
        all_song_ids.insert(s.id.clone());
    }
    for id in local_meta
        .deleted_liked
        .keys()
        .chain(rem.deleted_liked.keys())
    {
        all_song_ids.insert(id.clone());
    }

    let mut merged_liked_with_ts: Vec<(u64, Song)> = Vec::new();
    let mut merged_liked_timestamps: HashMap<String, u64> = HashMap::new();
    let mut merged_deleted_liked: HashMap<String, u64> = HashMap::new();

    for id in all_song_ids {
        let l_song = local_song_map.get(id.as_str()).copied();
        let r_song = remote_song_map.get(id.as_str()).copied();

        let l_like_ts = if l_song.is_some() {
            local_meta.liked_timestamps.get(&id).copied().unwrap_or(1)
        } else {
            0
        };
        let r_like_ts = if r_song.is_some() {
            rem.liked_timestamps.get(&id).copied().unwrap_or(1)
        } else {
            0
        };

        let l_del_ts = local_meta.deleted_liked.get(&id).copied().unwrap_or(0);
        let r_del_ts = rem.deleted_liked.get(&id).copied().unwrap_or(0);

        let best_like = l_like_ts.max(r_like_ts);
        let best_del = l_del_ts.max(r_del_ts);

        if best_like > best_del {
            let winner = match (l_song, r_song) {
                (Some(ls), Some(rs)) => {
                    if r_like_ts > l_like_ts {
                        rs.clone()
                    } else {
                        ls.clone()
                    }
                }
                (Some(ls), None) => ls.clone(),
                (None, Some(rs)) => rs.clone(),
                (None, None) => continue,
            };
            merged_liked_timestamps.insert(id, best_like);
            merged_liked_with_ts.push((best_like, winner));
        } else if best_del > 0 {
            merged_deleted_liked.insert(id, best_del);
        }
    }

    merged_liked_with_ts.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
    let merged_liked: Vec<Song> = merged_liked_with_ts.into_iter().map(|(_, s)| s).collect();

    // --- 2. Merge Playlists with tombstones ---
    let local_pl_map: HashMap<&str, &Playlist> =
        local_playlists.iter().map(|p| (p.id.as_str(), p)).collect();
    let remote_pl_map: HashMap<&str, &Playlist> = rem
        .playlists
        .iter()
        .map(|p| (p.id.as_str(), p))
        .collect();

    let mut all_pl_ids: HashSet<String> = HashSet::new();
    for p in local_playlists.iter().chain(rem.playlists.iter()) {
        all_pl_ids.insert(p.id.clone());
    }
    for id in local_meta
        .deleted_playlists
        .keys()
        .chain(rem.deleted_playlists.keys())
    {
        all_pl_ids.insert(id.clone());
    }

    let mut merged_playlists: Vec<Playlist> = Vec::new();
    let mut merged_deleted_playlists: HashMap<String, u64> = HashMap::new();

    for id in all_pl_ids {
        let l_pl = local_pl_map.get(id.as_str()).copied();
        let r_pl = remote_pl_map.get(id.as_str()).copied();

        let l_ts = l_pl.map(playlist_effective_ts).unwrap_or(0);
        let r_ts = r_pl.map(playlist_effective_ts).unwrap_or(0);

        let l_del = local_meta.deleted_playlists.get(&id).copied().unwrap_or(0);
        let r_del = rem.deleted_playlists.get(&id).copied().unwrap_or(0);

        let best_ts = l_ts.max(r_ts);
        let best_del = l_del.max(r_del);

        if best_ts > best_del {
            let mut winner = match (l_pl, r_pl) {
                (Some(lp), Some(rp)) => {
                    if r_ts > l_ts {
                        rp.clone()
                    } else {
                        lp.clone()
                    }
                }
                (Some(lp), None) => lp.clone(),
                (None, Some(rp)) => rp.clone(),
                (None, None) => continue,
            };
            winner.updated_at = best_ts.max(winner.created_at);
            merged_playlists.push(winner);
        } else if best_del > 0 {
            merged_deleted_playlists.insert(id, best_del);
        }
    }

    merged_playlists.sort_by(|a, b| {
        playlist_effective_ts(b)
            .cmp(&playlist_effective_ts(a))
            .then_with(|| a.id.cmp(&b.id))
    });

    // --- 2b. Merge Pinned Artists with tombstones ---
    let local_pin_map: HashMap<&str, &PinnedArtist> = local_pinned
        .iter()
        .map(|a| (a.browse_id.as_str(), a))
        .collect();
    let remote_pin_map: HashMap<&str, &PinnedArtist> = rem
        .pinned_artists
        .iter()
        .map(|a| (a.browse_id.as_str(), a))
        .collect();

    let mut all_pin_ids: HashSet<String> = HashSet::new();
    for a in local_pinned.iter().chain(rem.pinned_artists.iter()) {
        all_pin_ids.insert(a.browse_id.clone());
    }
    for id in local_meta
        .deleted_pinned_artists
        .keys()
        .chain(rem.deleted_pinned_artists.keys())
    {
        all_pin_ids.insert(id.clone());
    }

    let mut merged_pinned_with_ts: Vec<(u64, PinnedArtist)> = Vec::new();
    let mut merged_pinned_timestamps: HashMap<String, u64> = HashMap::new();
    let mut merged_deleted_pinned: HashMap<String, u64> = HashMap::new();

    for id in all_pin_ids {
        let l_art = local_pin_map.get(id.as_str()).copied();
        let r_art = remote_pin_map.get(id.as_str()).copied();

        let l_ts = if let Some(la) = l_art {
            local_meta
                .pinned_timestamps
                .get(&id)
                .copied()
                .unwrap_or_else(|| la.pinned_at.max(1))
        } else {
            0
        };
        let r_ts = if let Some(ra) = r_art {
            rem.pinned_timestamps
                .get(&id)
                .copied()
                .unwrap_or_else(|| ra.pinned_at.max(1))
        } else {
            0
        };

        let l_del = local_meta
            .deleted_pinned_artists
            .get(&id)
            .copied()
            .unwrap_or(0);
        let r_del = rem.deleted_pinned_artists.get(&id).copied().unwrap_or(0);

        let best_ts = l_ts.max(r_ts);
        let best_del = l_del.max(r_del);

        if best_ts > best_del {
            let mut winner = match (l_art, r_art) {
                (Some(la), Some(ra)) => {
                    if r_ts > l_ts {
                        ra.clone()
                    } else {
                        la.clone()
                    }
                }
                (Some(la), None) => la.clone(),
                (None, Some(ra)) => ra.clone(),
                (None, None) => continue,
            };
            winner.pinned_at = best_ts;
            merged_pinned_timestamps.insert(id, best_ts);
            merged_pinned_with_ts.push((best_ts, winner));
        } else if best_del > 0 {
            merged_deleted_pinned.insert(id, best_del);
        }
    }

    merged_pinned_with_ts
        .sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.browse_id.cmp(&b.1.browse_id)));
    let merged_pinned: Vec<PinnedArtist> = merged_pinned_with_ts.into_iter().map(|(_, a)| a).collect();

    // --- 3. Merge Taste Profile ---
    let merged_taste = merge_taste_profiles(local_taste, &rem.taste_profile);

    let merged_meta = SyncMetadata {
        liked_timestamps: merged_liked_timestamps.clone(),
        deleted_liked: merged_deleted_liked.clone(),
        deleted_playlists: merged_deleted_playlists.clone(),
        pinned_timestamps: merged_pinned_timestamps.clone(),
        deleted_pinned_artists: merged_deleted_pinned.clone(),
    };

    let changed_local = song_fingerprints(&merged_liked) != song_fingerprints(local_liked)
        || !playlists_equal(&merged_playlists, local_playlists)
        || pinned_fingerprints(&merged_pinned) != pinned_fingerprints(local_pinned)
        || merged_meta != *local_meta
        || !taste_equal(&merged_taste, local_taste);

    let changed_remote = rem.schema_version != SYNC_SCHEMA_VERSION
        || song_fingerprints(&merged_liked) != song_fingerprints(&rem.liked_songs)
        || merged_liked_timestamps != rem.liked_timestamps
        || merged_deleted_liked != rem.deleted_liked
        || !playlists_equal(&merged_playlists, &rem.playlists)
        || merged_deleted_playlists != rem.deleted_playlists
        || pinned_fingerprints(&merged_pinned) != pinned_fingerprints(&rem.pinned_artists)
        || merged_pinned_timestamps != rem.pinned_timestamps
        || merged_deleted_pinned != rem.deleted_pinned_artists
        || !taste_equal(&merged_taste, &rem.taste_profile);

    let snapshot = DriveSyncSnapshot {
        schema_version: SYNC_SCHEMA_VERSION,
        updated_at: now,
        liked_songs: merged_liked,
        liked_timestamps: merged_liked_timestamps,
        deleted_liked: merged_deleted_liked,
        playlists: merged_playlists,
        deleted_playlists: merged_deleted_playlists,
        pinned_artists: merged_pinned,
        pinned_timestamps: merged_pinned_timestamps,
        deleted_pinned_artists: merged_deleted_pinned,
        taste_profile: merged_taste,
    };

    (snapshot, merged_meta, changed_local, changed_remote)
}

async fn find_sync_file_id(access_token: &str) -> Result<Option<String>, DriveError> {
    let url = format!(
        "{}?spaces=appDataFolder&q=name%3D%27{}%27%20and%20trashed%3Dfalse&fields=files(id,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=5",
        DRIVE_FILES_API, DRIVE_SYNC_FILENAME
    );

    let resp = HTTP_CLIENT
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| DriveError::Other(format!("Drive list network error: {}", e)))?;

    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(DriveError::Unauthorized);
    }
    let body = resp
        .text()
        .await
        .map_err(|e| DriveError::Other(format!("Failed reading Drive list response: {}", e)))?;
    if !status.is_success() {
        return Err(DriveError::Other(format!(
            "Drive file lookup failed ({}): {}",
            status, body
        )));
    }

    let parsed: DriveFileList = serde_json::from_str(&body)
        .map_err(|e| DriveError::Other(format!("Invalid Drive file list JSON: {}", e)))?;
    Ok(parsed.files.into_iter().next().map(|f| f.id))
}

async fn download_sync_file(
    access_token: &str,
    file_id: &str,
) -> Result<DriveSyncSnapshot, DriveError> {
    let url = format!("{}/{}?alt=media", DRIVE_FILES_API, file_id);
    let resp = HTTP_CLIENT
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| DriveError::Other(format!("Drive download network error: {}", e)))?;

    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(DriveError::Unauthorized);
    }
    if status.as_u16() == 404 {
        return Err(DriveError::NotFound);
    }
    let body = resp
        .text()
        .await
        .map_err(|e| DriveError::Other(format!("Failed reading Drive sync file: {}", e)))?;
    if !status.is_success() {
        return Err(DriveError::Other(format!(
            "Drive download failed ({}): {}",
            status, body
        )));
    }

    serde_json::from_str(&body)
        .map_err(|e| DriveError::Other(format!("Corrupt remote sync snapshot JSON: {}", e)))
}

async fn create_drive_file(
    access_token: &str,
    snapshot_json: &str,
) -> Result<String, DriveError> {
    let boundary = "vibes_appdata_sync_boundary_9f3c7d";
    let metadata_json = serde_json::json!({
        "name": DRIVE_SYNC_FILENAME,
        "parents": ["appDataFolder"],
        "mimeType": "application/json"
    })
    .to_string();

    let body = format!(
        "--{b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{b}\r\nContent-Type: application/json\r\n\r\n{data}\r\n--{b}--",
        b = boundary,
        meta = metadata_json,
        data = snapshot_json
    );

    let url = format!("{}?uploadType=multipart&fields=id", DRIVE_UPLOAD_API);
    let resp = HTTP_CLIENT
        .post(&url)
        .bearer_auth(access_token)
        .header(
            "Content-Type",
            format!("multipart/related; boundary={}", boundary),
        )
        .body(body)
        .send()
        .await
        .map_err(|e| DriveError::Other(format!("Drive create network error: {}", e)))?;

    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(DriveError::Unauthorized);
    }
    let text = resp
        .text()
        .await
        .map_err(|e| DriveError::Other(format!("Failed reading Drive create response: {}", e)))?;
    if !status.is_success() {
        return Err(DriveError::Other(format!(
            "Drive file creation failed ({}): {}",
            status, text
        )));
    }

    let created: DriveFileEntry = serde_json::from_str(&text)
        .map_err(|e| DriveError::Other(format!("Invalid Drive create JSON: {}", e)))?;
    Ok(created.id)
}

async fn update_drive_file(
    access_token: &str,
    file_id: &str,
    snapshot_json: &str,
) -> Result<String, DriveError> {
    let url = format!(
        "{}/{}?uploadType=media&fields=id",
        DRIVE_UPLOAD_API, file_id
    );
    let resp = HTTP_CLIENT
        .patch(&url)
        .bearer_auth(access_token)
        .header("Content-Type", "application/json")
        .body(snapshot_json.to_string())
        .send()
        .await
        .map_err(|e| DriveError::Other(format!("Drive update network error: {}", e)))?;

    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(DriveError::Unauthorized);
    }
    if status.as_u16() == 404 {
        return Err(DriveError::NotFound);
    }
    let text = resp
        .text()
        .await
        .map_err(|e| DriveError::Other(format!("Failed reading Drive update response: {}", e)))?;
    if !status.is_success() {
        return Err(DriveError::Other(format!(
            "Drive update failed ({}): {}",
            status, text
        )));
    }
    Ok(file_id.to_string())
}

async fn download_remote_with_token(
    token: &str,
) -> Result<(Option<String>, Option<DriveSyncSnapshot>), DriveError> {
    let Some(file_id) = find_sync_file_id(token).await? else {
        return Ok((None, None));
    };
    match download_sync_file(token, &file_id).await {
        Ok(snapshot) => Ok((Some(file_id), Some(snapshot))),
        Err(DriveError::NotFound) => Ok((None, None)),
        Err(e) => Err(e),
    }
}

async fn upload_remote_with_token(
    token: &str,
    existing_file_id: Option<&str>,
    snapshot_json: &str,
) -> Result<String, DriveError> {
    if let Some(fid) = existing_file_id {
        match update_drive_file(token, fid, snapshot_json).await {
            Ok(id) => return Ok(id),
            Err(DriveError::NotFound) => {}
            Err(e) => return Err(e),
        }
    }
    create_drive_file(token, snapshot_json).await
}

async fn run_drive_op_with_retry<T, F, Fut>(mut op: F) -> Result<T, String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<T, DriveError>>,
{
    let first_token = auth::get_valid_access_token(false).await?;
    match op(first_token).await {
        Ok(val) => Ok(val),
        Err(DriveError::Unauthorized) => {
            let refreshed = auth::get_valid_access_token(true).await?;
            match op(refreshed).await {
                Ok(val) => Ok(val),
                Err(DriveError::Unauthorized) => {
                    auth::mark_needs_reauth();
                    Err("Google Drive access expired. Please sign in again.".to_string())
                }
                Err(e) => Err(e.into_message()),
            }
        }
        Err(e) => Err(e.into_message()),
    }
}

/// Synchronizes local liked songs, playlists, and taste profile with Google Drive `appDataFolder`.
pub async fn sync_with_drive(
    app: &AppHandle,
    local_taste_json: serde_json::Value,
) -> Result<SyncMergeOutcome, String> {
    let _lock = SYNC_MUTEX.lock().await;

    let (remote_file_id, remote_snapshot) = run_drive_op_with_retry(|token| async move {
        download_remote_with_token(&token).await
    })
    .await?;

    let (local_liked, local_playlists, local_pinned, local_meta) =
        library::export_sync_snapshot_parts()?;
    let local_taste = parse_taste_profile(local_taste_json);

    let (merged_snapshot, merged_meta, changed_local, changed_remote) = merge_snapshots(
        &local_liked,
        &local_playlists,
        &local_pinned,
        &local_meta,
        &local_taste,
        remote_snapshot.as_ref(),
    );

    if changed_local {
        library::apply_synced_library(
            merged_snapshot.liked_songs.clone(),
            merged_snapshot.playlists.clone(),
            merged_snapshot.pinned_artists.clone(),
            merged_meta,
        )?;
    }

    let final_file_id = if changed_remote || remote_file_id.is_none() {
        let payload_json = serde_json::to_string(&merged_snapshot)
            .map_err(|e| format!("Failed serializing sync snapshot: {}", e))?;
        let fid_ref = remote_file_id.clone();
        let json_ref = payload_json.clone();
        Some(
            run_drive_op_with_retry(|token| {
                let fid = fid_ref.clone();
                let payload = json_ref.clone();
                async move { upload_remote_with_token(&token, fid.as_deref(), &payload).await }
            })
            .await?,
        )
    } else {
        remote_file_id
    };

    let synced_at = merged_snapshot.updated_at;
    auth::update_sync_metadata(final_file_id, synced_at);

    let status = auth::get_auth_status();
    let _ = app.emit("google-auth-updated", &status);

    let taste_profile_json = serde_json::to_value(&merged_snapshot.taste_profile)
        .map_err(|e| format!("Failed serializing merged taste profile: {}", e))?;

    Ok(SyncMergeOutcome {
        liked_songs: merged_snapshot.liked_songs,
        playlists: merged_snapshot.playlists,
        pinned_artists: merged_snapshot.pinned_artists,
        taste_profile_json,
        synced_at,
        changed_local,
        changed_remote,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(id: &str, title: &str) -> Song {
        Song {
            id: id.to_string(),
            title: title.to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            duration: "3:00".to_string(),
            thumb: String::new(),
            ..Default::default()
        }
    }

    fn playlist(id: &str, name: &str, updated_at: u64, song_ids: &[&str]) -> Playlist {
        Playlist {
            id: id.to_string(),
            name: name.to_string(),
            created_at: 100,
            updated_at,
            songs: song_ids.iter().map(|sid| song(sid, sid)).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn test_merge_likes_and_tombstones() {
        let local_liked = vec![song("s1", "One"), song("s2", "Two")];
        let mut local_meta = SyncMetadata::default();
        local_meta.liked_timestamps.insert("s1".into(), 200);
        local_meta.liked_timestamps.insert("s2".into(), 100);
        local_meta.deleted_liked.insert("s3".into(), 300);

        let mut rem_timestamps = HashMap::new();
        rem_timestamps.insert("s2".into(), 100);
        rem_timestamps.insert("s3".into(), 250); // older than local unlike (300) -> stays deleted
        rem_timestamps.insert("s4".into(), 400); // liked remotely, absent locally -> added

        let mut rem_deleted = HashMap::new();
        rem_deleted.insert("s1".into(), 500); // deleted remotely AFTER local like (200) -> removed

        let remote = DriveSyncSnapshot {
            schema_version: 1,
            updated_at: 500,
            liked_songs: vec![song("s2", "Two"), song("s3", "Three"), song("s4", "Four")],
            liked_timestamps: rem_timestamps,
            deleted_liked: rem_deleted,
            playlists: vec![],
            deleted_playlists: HashMap::new(),
            taste_profile: TasteProfilePayload::default(),
            ..Default::default()
        };

        let (merged, _meta, changed_local, changed_remote) = merge_snapshots(
            &local_liked,
            &[],
            &[],
            &local_meta,
            &TasteProfilePayload::default(),
            Some(&remote),
        );

        let ids: Vec<&str> = merged.liked_songs.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["s4", "s2"]);
        assert!(changed_local);
        assert!(changed_remote);
        assert_eq!(merged.deleted_liked.get("s1").copied(), Some(500));
        assert_eq!(merged.deleted_liked.get("s3").copied(), Some(300));
    }

    #[test]
    fn test_merge_playlists_latest_update_and_delete() {
        let local_pls = vec![
            playlist("pl_1", "Old Name", 150, &["a"]),
            playlist("pl_deleted_remote", "Bye", 200, &["x"]),
            playlist("pl_3", "Local Only", 240, &["d"]),
        ];
        let local_meta = SyncMetadata::default();

        let mut rem_del_pl = HashMap::new();
        rem_del_pl.insert("pl_deleted_remote".into(), 250);

        let remote = DriveSyncSnapshot {
            schema_version: 1,
            updated_at: 300,
            liked_songs: vec![],
            liked_timestamps: HashMap::new(),
            deleted_liked: HashMap::new(),
            playlists: vec![
                playlist("pl_1", "New Name", 280, &["a", "b"]),
                playlist("pl_2", "Remote Mix", 260, &["c"]),
            ],
            deleted_playlists: rem_del_pl,
            taste_profile: TasteProfilePayload::default(),
            ..Default::default()
        };

        let (merged, _meta, changed_local, changed_remote) = merge_snapshots(
            &[],
            &local_pls,
            &[],
            &local_meta,
            &TasteProfilePayload::default(),
            Some(&remote),
        );

        assert!(changed_local);
        assert!(changed_remote);
        assert_eq!(merged.playlists.len(), 3);
        assert_eq!(merged.playlists[0].id, "pl_1");
        assert_eq!(merged.playlists[0].name, "New Name");
        assert_eq!(merged.playlists[0].songs.len(), 2);
        assert_eq!(merged.playlists[1].id, "pl_2");
        assert_eq!(merged.playlists[2].id, "pl_3");

        // Second merge against merged output must be a clean no-op
        let (_merged2, _meta2, cl2, cr2) = merge_snapshots(
            &merged.liked_songs,
            &merged.playlists,
            &merged.pinned_artists,
            &SyncMetadata {
                liked_timestamps: merged.liked_timestamps.clone(),
                deleted_liked: merged.deleted_liked.clone(),
                deleted_playlists: merged.deleted_playlists.clone(),
                pinned_timestamps: merged.pinned_timestamps.clone(),
                deleted_pinned_artists: merged.deleted_pinned_artists.clone(),
            },
            &merged.taste_profile,
            Some(&merged),
        );
        assert!(!cl2);
        assert!(!cr2);
    }

    #[test]
    fn test_merge_pinned_artists_with_tombstones() {
        let local_pinned = vec![
            PinnedArtist {
                browse_id: "UC1".into(),
                name: "Artist One".into(),
                thumb: "t1".into(),
                subscribers: "1M".into(),
                pinned_at: 200,
            },
            PinnedArtist {
                browse_id: "UC_unpinned_remote".into(),
                name: "Artist Two".into(),
                thumb: "".into(),
                subscribers: "".into(),
                pinned_at: 100,
            },
        ];
        let mut local_meta = SyncMetadata::default();
        local_meta.pinned_timestamps.insert("UC1".into(), 200);
        local_meta.pinned_timestamps.insert("UC_unpinned_remote".into(), 100);
        local_meta.deleted_pinned_artists.insert("UC_unpinned_local".into(), 300);

        let mut rem_ts = HashMap::new();
        rem_ts.insert("UC_unpinned_local".into(), 250);
        rem_ts.insert("UC3".into(), 400);

        let mut rem_del = HashMap::new();
        rem_del.insert("UC_unpinned_remote".into(), 350);

        let remote = DriveSyncSnapshot {
            schema_version: SYNC_SCHEMA_VERSION,
            updated_at: 400,
            pinned_artists: vec![
                PinnedArtist {
                    browse_id: "UC_unpinned_local".into(),
                    name: "Unpinned Local".into(),
                    ..Default::default()
                },
                PinnedArtist {
                    browse_id: "UC3".into(),
                    name: "Artist Three".into(),
                    pinned_at: 400,
                    ..Default::default()
                },
            ],
            pinned_timestamps: rem_ts,
            deleted_pinned_artists: rem_del,
            ..Default::default()
        };

        let (merged, _meta, changed_local, changed_remote) = merge_snapshots(
            &[],
            &[],
            &local_pinned,
            &local_meta,
            &TasteProfilePayload::default(),
            Some(&remote),
        );
        assert!(changed_local);
        assert!(changed_remote);
        let ids: Vec<&str> = merged.pinned_artists.iter().map(|a| a.browse_id.as_str()).collect();
        assert_eq!(ids, vec!["UC3", "UC1"]);
        assert_eq!(merged.deleted_pinned_artists.get("UC_unpinned_local").copied(), Some(300));
        assert_eq!(merged.deleted_pinned_artists.get("UC_unpinned_remote").copied(), Some(350));
    }

    #[test]
    fn test_merge_taste_profiles_max_counts_and_searches() {
        let mut loc_counts = HashMap::new();
        loc_counts.insert("s1".into(), 5);
        loc_counts.insert("s2".into(), 2);

        let mut rem_counts = HashMap::new();
        rem_counts.insert("s1".into(), 3);
        rem_counts.insert("s2".into(), 8);
        rem_counts.insert("s3".into(), 1);

        let local = TasteProfilePayload {
            history: vec![TasteHistoryItem {
                song: song("s1", "One"),
                played_at: 200,
                play_count: 5,
            }],
            play_counts: loc_counts,
            artist_affinities: HashMap::new(),
            recent_searches: vec!["Lo-Fi".into(), "Jazz".into()],
            daily_usage_devices: HashMap::from([
                ("2026-12-04".into(), HashMap::from([("dev_a".into(), 300)])),
                ("2026-12-05".into(), HashMap::from([("dev_a".into(), 600), ("dev_b".into(), 90)])),
            ]),
        };
        let remote = TasteProfilePayload {
            history: vec![TasteHistoryItem {
                song: song("s2", "Two"),
                played_at: 300,
                play_count: 8,
            }],
            play_counts: rem_counts,
            artist_affinities: HashMap::new(),
            recent_searches: vec!["jazz".into(), "Ambient".into()],
            daily_usage_devices: HashMap::from([
                ("2026-12-05".into(), HashMap::from([("dev_a".into(), 450), ("dev_b".into(), 240)])),
                ("2026-12-06".into(), HashMap::from([("dev_b".into(), 120)])),
            ]),
        };

        let merged = merge_taste_profiles(&local, &remote);
        assert_eq!(merged.play_counts.get("s1").copied(), Some(5));
        assert_eq!(merged.play_counts.get("s2").copied(), Some(8));
        assert_eq!(merged.play_counts.get("s3").copied(), Some(1));
        assert_eq!(merged.history[0].song.id, "s2");
        assert_eq!(merged.recent_searches, vec!["Lo-Fi", "Jazz", "Ambient"]);
        assert_eq!(
            merged.daily_usage_devices.get("2026-12-05").and_then(|d| d.get("dev_a")).copied(),
            Some(600)
        );
        assert_eq!(
            merged.daily_usage_devices.get("2026-12-05").and_then(|d| d.get("dev_b")).copied(),
            Some(240)
        );
        assert_eq!(
            merged.daily_usage_devices.get("2026-12-06").and_then(|d| d.get("dev_b")).copied(),
            Some(120)
        );
        // Re-merging merged result must be strictly idempotent
        let merged_again = merge_taste_profiles(&merged, &merged);
        assert!(taste_equal(&merged, &merged_again));
    }
}
