use crate::cache::get_app_dir;
use crate::models::{PinnedArtist, Playlist, Song};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{mpsc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_TOMBSTONES: usize = 500;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncMetadata {
    #[serde(default)]
    pub liked_timestamps: HashMap<String, u64>,
    #[serde(default)]
    pub deleted_liked: HashMap<String, u64>,
    #[serde(default)]
    pub deleted_playlists: HashMap<String, u64>,
    #[serde(default)]
    pub pinned_timestamps: HashMap<String, u64>,
    #[serde(default)]
    pub deleted_pinned_artists: HashMap<String, u64>,
}

static FAVORITES_CACHE: LazyLock<Mutex<Option<Vec<Song>>>> = LazyLock::new(|| Mutex::new(None));
static PLAYLISTS_CACHE: LazyLock<Mutex<Option<Vec<Playlist>>>> = LazyLock::new(|| Mutex::new(None));
static PINNED_ARTISTS_CACHE: LazyLock<Mutex<Option<Vec<PinnedArtist>>>> = LazyLock::new(|| Mutex::new(None));
static SYNC_META_CACHE: LazyLock<Mutex<Option<SyncMetadata>>> = LazyLock::new(|| Mutex::new(None));

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn bump_ts(prev_ts: u64) -> u64 {
    now_secs().max(prev_ts.saturating_add(1))
}

fn prune_tombstones(map: &mut HashMap<String, u64>) {
    if map.len() <= MAX_TOMBSTONES {
        return;
    }
    let mut entries: Vec<(String, u64)> = map.drain().collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1));
    entries.truncate(MAX_TOMBSTONES);
    for (k, v) in entries {
        map.insert(k, v);
    }
}

fn get_sync_meta_file() -> PathBuf {
    get_app_dir().join("sync_meta.json")
}

fn load_sync_meta_unlocked() -> SyncMetadata {
    let file = get_sync_meta_file();
    if !file.exists() {
        return SyncMetadata::default();
    }
    fs::read_to_string(&file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn with_sync_meta_mut<F>(f: F)
where
    F: FnOnce(&mut SyncMetadata) -> bool,
{
    let Ok(mut guard) = SYNC_META_CACHE.lock() else {
        return;
    };
    if guard.is_none() {
        *guard = Some(load_sync_meta_unlocked());
    }
    let meta = guard.as_mut().unwrap();
    if f(meta) {
        prune_tombstones(&mut meta.deleted_liked);
        prune_tombstones(&mut meta.deleted_playlists);
        prune_tombstones(&mut meta.deleted_pinned_artists);
        if let Ok(json_str) = serde_json::to_string(meta) {
            enqueue_write(get_sync_meta_file(), json_str);
        }
    }
}

static DISK_WRITER: LazyLock<mpsc::Sender<(PathBuf, String)>> = LazyLock::new(|| {
    let (tx, rx) = mpsc::channel::<(PathBuf, String)>();
    std::thread::spawn(move || {
        while let Ok((path, content)) = rx.recv() {
            // Coalesce back-to-back writes targeting the same file in order
            let mut latest_for_path = std::collections::HashMap::new();
            latest_for_path.insert(path, content);
            while let Ok((next_path, next_content)) = rx.try_recv() {
                latest_for_path.insert(next_path, next_content);
            }
            for (target_path, json_str) in latest_for_path {
                let _ = fs::write(target_path, json_str);
            }
        }
    });
    tx
});

fn enqueue_write(file: PathBuf, json_str: String) {
    if DISK_WRITER.send((file.clone(), json_str.clone())).is_err() {
        let _ = fs::write(file, json_str);
    }
}

fn get_fav_file() -> PathBuf {
    get_app_dir().join("favorites.json")
}

fn load_favorites_unlocked() -> Result<Vec<Song>, String> {
    let file = get_fav_file();
    if !file.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&file).map_err(|e| format!("Failed to read favorites: {}", e))?;
    let songs: Vec<Song> = serde_json::from_str(&content).unwrap_or_default();
    Ok(songs)
}

pub fn get_favorites() -> Result<Vec<Song>, String> {
    let mut guard = FAVORITES_CACHE.lock().map_err(|_| "Favorites lock poisoned".to_string())?;
    if let Some(ref cached) = *guard {
        return Ok(cached.clone());
    }
    let songs = load_favorites_unlocked()?;
    *guard = Some(songs.clone());
    Ok(songs)
}

pub fn toggle_favorite(song: Song) -> Result<bool, String> {
    let (is_fav, mutated_id) = {
        let mut guard = FAVORITES_CACHE.lock().map_err(|_| "Favorites lock poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(load_favorites_unlocked().unwrap_or_default());
        }
        let songs = guard.as_mut().unwrap();
        let id = song.id.clone();
        let exists = songs.iter().position(|s| s.id == id);

        let is_fav = if let Some(index) = exists {
            songs.remove(index);
            false
        } else {
            songs.insert(0, song);
            true
        };

        let json_str = serde_json::to_string(songs)
            .map_err(|e| format!("Failed to serialize favorites: {}", e))?;
        enqueue_write(get_fav_file(), json_str);

        (is_fav, id)
    };

    with_sync_meta_mut(|meta| {
        if is_fav {
            let prev_del = meta.deleted_liked.remove(&mutated_id).unwrap_or(0);
            let prev_like = meta.liked_timestamps.get(&mutated_id).copied().unwrap_or(0);
            meta.liked_timestamps
                .insert(mutated_id, bump_ts(prev_del.max(prev_like)));
        } else {
            let prev_like = meta.liked_timestamps.remove(&mutated_id).unwrap_or(0);
            let prev_del = meta.deleted_liked.get(&mutated_id).copied().unwrap_or(0);
            meta.deleted_liked
                .insert(mutated_id, bump_ts(prev_like.max(prev_del)));
        }
        true
    });

    Ok(is_fav)
}

pub fn is_favorite(id: &str) -> bool {
    if let Ok(songs) = get_favorites() {
        songs.iter().any(|s| s.id == id)
    } else {
        false
    }
}

fn get_playlists_file() -> PathBuf {
    get_app_dir().join("playlists.json")
}

fn load_playlists_unlocked() -> Result<Vec<Playlist>, String> {
    let file = get_playlists_file();
    if !file.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&file).map_err(|e| format!("Failed to read playlists: {}", e))?;
    let playlists: Vec<Playlist> = serde_json::from_str(&content).unwrap_or_default();
    Ok(playlists)
}

pub fn get_playlists() -> Result<Vec<Playlist>, String> {
    let mut guard = PLAYLISTS_CACHE.lock().map_err(|_| "Playlists lock poisoned".to_string())?;
    if let Some(ref cached) = *guard {
        return Ok(cached.clone());
    }
    let playlists = load_playlists_unlocked()?;
    *guard = Some(playlists.clone());
    Ok(playlists)
}

fn save_playlists_async(playlists: &[Playlist]) -> Result<(), String> {
    let json_str = serde_json::to_string(playlists)
        .map_err(|e| format!("Failed to serialize playlists: {}", e))?;
    enqueue_write(get_playlists_file(), json_str);
    Ok(())
}

fn with_playlists_mut<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&mut Vec<Playlist>) -> Result<(R, bool), String>,
{
    let mut guard = PLAYLISTS_CACHE.lock().map_err(|_| "Playlists lock poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(load_playlists_unlocked().unwrap_or_default());
    }
    let playlists = guard.as_mut().unwrap();
    let (res, dirty) = f(playlists)?;
    if dirty {
        save_playlists_async(playlists)?;
    }
    Ok(res)
}

pub const MAX_PLAYLIST_NAME_CHARS: usize = 40;

fn normalize_playlist_name(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn validate_playlist_name(raw: &str) -> Result<String, String> {
    let clean = normalize_playlist_name(raw);
    if clean.is_empty() {
        return Err("Playlist name cannot be empty".to_string());
    }
    if clean.chars().count() > MAX_PLAYLIST_NAME_CHARS {
        return Err(format!(
            "Playlist name too long (max {} characters)",
            MAX_PLAYLIST_NAME_CHARS
        ));
    }
    Ok(clean)
}

fn clamp_imported_playlist_name(raw: &str) -> String {
    let clean = normalize_playlist_name(raw);
    if clean.is_empty() {
        return "Imported Playlist".to_string();
    }
    if clean.chars().count() <= MAX_PLAYLIST_NAME_CHARS {
        return clean;
    }
    clean.chars().take(MAX_PLAYLIST_NAME_CHARS).collect::<String>().trim_end().to_string()
}

pub fn create_playlist(name: String) -> Result<Playlist, String> {
    let clean_name = validate_playlist_name(&name)?;
    let playlist = with_playlists_mut(|playlists| {
        let now = now_secs();
        let id = format!("pl_{}_{}", now, playlists.len() + 1);

        let playlist = Playlist {
            id,
            name: clean_name,
            created_at: now,
            updated_at: now,
            songs: Vec::new(),
            kind: "playlist".to_string(),
            browse_id: None,
            artist: None,
            year: None,
            cover_thumb: None,
        };
        playlists.push(playlist.clone());
        Ok((playlist, true))
    })?;
    let created_id = playlist.id.clone();
    with_sync_meta_mut(|meta| meta.deleted_playlists.remove(&created_id).is_some());
    Ok(playlist)
}

pub fn add_playlist(mut playlist: Playlist) -> Result<Playlist, String> {
    playlist.name = clamp_imported_playlist_name(&playlist.name);
    if playlist.kind.trim().is_empty() {
        playlist.kind = "playlist".to_string();
    }
    if playlist.updated_at == 0 {
        playlist.updated_at = playlist.created_at.max(now_secs());
    }
    let added = with_playlists_mut(|playlists| {
        if playlist.id.is_empty() || playlists.iter().any(|p| p.id == playlist.id) {
            let now = now_secs();
            playlist.id = format!("pl_{}_{}", now, playlists.len() + 1);
            playlist.updated_at = now.max(playlist.updated_at);
        }
        playlists.insert(0, playlist.clone());
        Ok((playlist, true))
    })?;
    let added_id = added.id.clone();
    with_sync_meta_mut(|meta| meta.deleted_playlists.remove(&added_id).is_some());
    Ok(added)
}

pub fn upsert_synced_playlist(
    mut playlist: Playlist,
    respect_deletes: bool,
) -> Result<Option<(Playlist, bool)>, String> {
    if playlist.id.trim().is_empty() {
        return Err("Synced playlist requires a deterministic id".to_string());
    }
    if respect_deletes {
        let is_deleted = SYNC_META_CACHE
            .lock()
            .ok()
            .map(|mut guard| {
                if guard.is_none() {
                    *guard = Some(load_sync_meta_unlocked());
                }
                guard
                    .as_ref()
                    .map(|m| m.deleted_playlists.contains_key(&playlist.id))
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        if is_deleted {
            return Ok(None);
        }
    }

    playlist.name = clamp_imported_playlist_name(&playlist.name);
    if playlist.kind.trim().is_empty() {
        playlist.kind = "playlist".to_string();
    }
    let now = now_secs();
    let result = with_playlists_mut(|playlists| {
        if let Some(existing) = playlists.iter_mut().find(|p| p.id == playlist.id) {
            let mut changed = false;
            if existing.name != playlist.name {
                existing.name = playlist.name.clone();
                changed = true;
            }
            if existing.cover_thumb.is_none() && playlist.cover_thumb.is_some() {
                existing.cover_thumb = playlist.cover_thumb.clone();
                changed = true;
            }
            if existing.browse_id.is_none() && playlist.browse_id.is_some() {
                existing.browse_id = playlist.browse_id.clone();
                changed = true;
            }
            let mut existing_ids: std::collections::HashSet<String> =
                existing.songs.iter().map(|s| s.id.clone()).collect();
            for s in playlist.songs {
                if existing_ids.insert(s.id.clone()) {
                    existing.songs.push(s);
                    changed = true;
                }
            }
            if changed {
                existing.updated_at = now.max(existing.updated_at.saturating_add(1));
            }
            Ok((Some((existing.clone(), false)), changed))
        } else {
            playlist.created_at = now;
            playlist.updated_at = now;
            playlists.insert(0, playlist.clone());
            Ok((Some((playlist, true)), true))
        }
    })?;

    if let Some((ref saved, _)) = result {
        if !respect_deletes {
            let sid = saved.id.clone();
            with_sync_meta_mut(|meta| meta.deleted_playlists.remove(&sid).is_some());
        }
    }
    Ok(result)
}

pub fn make_album_playlist_id(browse_id: &str) -> String {
    let clean: String = browse_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    format!("alb_{}", clean)
}

/// Saves or unsaves an album as a library Playlist (`kind = "album"`, deterministic `alb_<browse_id>` ID).
/// Returns `true` if now saved, `false` if unsaved.
pub fn toggle_save_album_playlist(mut album_playlist: Playlist) -> Result<bool, String> {
    let browse_id = album_playlist
        .browse_id
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    let target_id = if !browse_id.is_empty() {
        make_album_playlist_id(&browse_id)
    } else if !album_playlist.id.trim().is_empty() {
        album_playlist.id.trim().to_string()
    } else {
        return Err("Album identifier is missing".to_string());
    };

    album_playlist.id = target_id.clone();
    album_playlist.kind = "album".to_string();
    album_playlist.name = clamp_imported_playlist_name(&album_playlist.name);

    let mut existed_ts = 0u64;
    let saved = with_playlists_mut(|playlists| {
        if let Some(pos) = playlists.iter().position(|p| p.id == target_id) {
            let removed = playlists.remove(pos);
            existed_ts = removed.updated_at.max(removed.created_at);
            Ok((false, true))
        } else {
            let now = now_secs();
            if album_playlist.created_at == 0 {
                album_playlist.created_at = now;
            }
            album_playlist.updated_at = now.max(album_playlist.updated_at);
            playlists.insert(0, album_playlist);
            Ok((true, true))
        }
    })?;

    with_sync_meta_mut(|meta| {
        if saved {
            meta.deleted_playlists.remove(&target_id).is_some()
        } else {
            let old_del = meta.deleted_playlists.get(&target_id).copied().unwrap_or(0);
            meta.deleted_playlists
                .insert(target_id, bump_ts(existed_ts.max(old_del)));
            true
        }
    });

    Ok(saved)
}

pub fn get_pinned_artists_file() -> PathBuf {
    get_app_dir().join("pinned_artists.json")
}

fn load_pinned_artists_unlocked() -> Result<Vec<PinnedArtist>, String> {
    let file = get_pinned_artists_file();
    if !file.exists() {
        return Ok(Vec::new());
    }
    let data = fs::read_to_string(&file).map_err(|e| format!("Failed to read pinned artists: {}", e))?;
    let list: Vec<PinnedArtist> =
        serde_json::from_str(&data).map_err(|e| format!("Failed to parse pinned artists: {}", e))?;
    Ok(list)
}

pub fn get_pinned_artists() -> Result<Vec<PinnedArtist>, String> {
    let mut guard = PINNED_ARTISTS_CACHE
        .lock()
        .map_err(|_| "Pinned artists lock poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(load_pinned_artists_unlocked()?);
    }
    Ok(guard.as_ref().unwrap().clone())
}

pub fn toggle_pin_artist(mut artist: PinnedArtist) -> Result<bool, String> {
    let browse_id = artist.browse_id.trim().to_string();
    if browse_id.is_empty() {
        return Err("Artist browse_id is empty".to_string());
    }
    artist.browse_id = browse_id.clone();

    let (pinned, prev_ts) = {
        let mut guard = PINNED_ARTISTS_CACHE
            .lock()
            .map_err(|_| "Pinned artists lock poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(load_pinned_artists_unlocked()?);
        }
        let list = guard.as_mut().unwrap();
        let (pinned, prev_ts) = if let Some(pos) = list.iter().position(|a| a.browse_id == browse_id) {
            let removed = list.remove(pos);
            (false, removed.pinned_at)
        } else {
            let now = now_secs();
            if artist.pinned_at == 0 {
                artist.pinned_at = now;
            }
            list.insert(0, artist);
            (true, 0)
        };
        let json_str = serde_json::to_string(list)
            .map_err(|e| format!("Failed to serialize pinned artists: {}", e))?;
        enqueue_write(get_pinned_artists_file(), json_str);
        (pinned, prev_ts)
    };

    with_sync_meta_mut(|meta| {
        if pinned {
            let old_del = meta.deleted_pinned_artists.remove(&browse_id).unwrap_or(0);
            let old_ts = meta.pinned_timestamps.get(&browse_id).copied().unwrap_or(0);
            meta.pinned_timestamps
                .insert(browse_id, bump_ts(old_del.max(old_ts)));
            true
        } else {
            let old_ts = meta.pinned_timestamps.remove(&browse_id).unwrap_or(0);
            let old_del = meta.deleted_pinned_artists.get(&browse_id).copied().unwrap_or(0);
            meta.deleted_pinned_artists
                .insert(browse_id, bump_ts(prev_ts.max(old_ts).max(old_del)));
            true
        }
    });

    Ok(pinned)
}

pub fn delete_playlist(id: &str) -> Result<(), String> {
    let prev_ts = with_playlists_mut(|playlists| {
        let ts = playlists
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.updated_at.max(p.created_at))
            .unwrap_or(0);
        playlists.retain(|p| p.id != id);
        Ok((ts, true))
    })?;
    let deleted_id = id.to_string();
    with_sync_meta_mut(|meta| {
        let old_del = meta.deleted_playlists.get(&deleted_id).copied().unwrap_or(0);
        meta.deleted_playlists
            .insert(deleted_id, bump_ts(prev_ts.max(old_del)));
        true
    });
    Ok(())
}

pub fn rename_playlist(id: &str, new_name: String) -> Result<(), String> {
    let clean_name = validate_playlist_name(&new_name)?;
    with_playlists_mut(|playlists| {
        if let Some(p) = playlists.iter_mut().find(|p| p.id == id) {
            p.name = clean_name;
            p.updated_at = bump_ts(p.updated_at.max(p.created_at));
            Ok(((), true))
        } else {
            Err("Playlist not found".to_string())
        }
    })
}

pub fn toggle_in_playlist(playlist_id: &str, song: Song) -> Result<bool, String> {
    with_playlists_mut(|playlists| {
        if let Some(p) = playlists.iter_mut().find(|p| p.id == playlist_id) {
            let exists_idx = p.songs.iter().position(|s| s.id == song.id);
            let added = if let Some(idx) = exists_idx {
                p.songs.remove(idx);
                false
            } else {
                p.songs.push(song);
                true
            };
            p.updated_at = bump_ts(p.updated_at.max(p.created_at));
            Ok((added, true))
        } else {
            Err("Playlist not found".to_string())
        }
    })
}

pub fn remove_from_playlist(playlist_id: &str, song_id: &str) -> Result<(), String> {
    with_playlists_mut(|playlists| {
        if let Some(p) = playlists.iter_mut().find(|p| p.id == playlist_id) {
            p.songs.retain(|s| s.id != song_id);
            p.updated_at = bump_ts(p.updated_at.max(p.created_at));
            Ok(((), true))
        } else {
            Err("Playlist not found".to_string())
        }
    })
}

/// Returns a consistent snapshot of `(liked_songs, playlists, pinned_artists, sync_meta)` and
/// backfills timestamps once for legacy items that pre-date sync metadata.
pub fn export_sync_snapshot_parts() -> Result<(Vec<Song>, Vec<Playlist>, Vec<PinnedArtist>, SyncMetadata), String> {
    let songs = get_favorites()?;
    let mut playlists = get_playlists()?;
    let mut pinned = get_pinned_artists()?;
    let now = now_secs();

    let mut meta = {
        let mut guard = SYNC_META_CACHE
            .lock()
            .map_err(|_| "Sync meta lock poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(load_sync_meta_unlocked());
        }
        guard.as_ref().unwrap().clone()
    };

    let mut backfilled_meta = false;
    for (idx, s) in songs.iter().enumerate() {
        if !meta.liked_timestamps.contains_key(&s.id) {
            meta.liked_timestamps
                .insert(s.id.clone(), now.saturating_sub(idx as u64).max(1));
            backfilled_meta = true;
        }
    }
    for (idx, artist) in pinned.iter_mut().enumerate() {
        if !meta.pinned_timestamps.contains_key(&artist.browse_id) {
            let ts = artist.pinned_at.max(now.saturating_sub(idx as u64).max(1));
            artist.pinned_at = ts;
            meta.pinned_timestamps.insert(artist.browse_id.clone(), ts);
            backfilled_meta = true;
        }
    }

    let mut backfilled_playlists = false;
    for pl in playlists.iter_mut() {
        if pl.updated_at == 0 {
            pl.updated_at = pl.created_at.max(now);
            backfilled_playlists = true;
        }
    }

    if backfilled_meta {
        with_sync_meta_mut(|m| {
            for (k, v) in &meta.liked_timestamps {
                m.liked_timestamps.entry(k.clone()).or_insert(*v);
            }
            for (k, v) in &meta.pinned_timestamps {
                m.pinned_timestamps.entry(k.clone()).or_insert(*v);
            }
            true
        });
    }
    if backfilled_playlists {
        let _ = with_playlists_mut(|pls| {
            for pl in pls.iter_mut() {
                if pl.updated_at == 0 {
                    pl.updated_at = pl.created_at.max(now);
                }
            }
            Ok(((), true))
        });
    }

    Ok((songs, playlists, pinned, meta))
}

/// Atomically applies merged sync state to caches and enqueues disk writes.
pub fn apply_synced_library(
    liked_songs: Vec<Song>,
    playlists: Vec<Playlist>,
    pinned_artists: Vec<PinnedArtist>,
    mut sync_meta: SyncMetadata,
) -> Result<(), String> {
    prune_tombstones(&mut sync_meta.deleted_liked);
    prune_tombstones(&mut sync_meta.deleted_playlists);
    prune_tombstones(&mut sync_meta.deleted_pinned_artists);

    let fav_json = serde_json::to_string(&liked_songs)
        .map_err(|e| format!("Failed to serialize synced favorites: {}", e))?;
    let pl_json = serde_json::to_string(&playlists)
        .map_err(|e| format!("Failed to serialize synced playlists: {}", e))?;
    let pinned_json = serde_json::to_string(&pinned_artists)
        .map_err(|e| format!("Failed to serialize synced pinned artists: {}", e))?;
    let meta_json = serde_json::to_string(&sync_meta)
        .map_err(|e| format!("Failed to serialize sync metadata: {}", e))?;

    {
        let mut fav_guard = FAVORITES_CACHE
            .lock()
            .map_err(|_| "Favorites lock poisoned".to_string())?;
        let mut pl_guard = PLAYLISTS_CACHE
            .lock()
            .map_err(|_| "Playlists lock poisoned".to_string())?;
        let mut pinned_guard = PINNED_ARTISTS_CACHE
            .lock()
            .map_err(|_| "Pinned artists lock poisoned".to_string())?;
        let mut meta_guard = SYNC_META_CACHE
            .lock()
            .map_err(|_| "Sync meta lock poisoned".to_string())?;
        *fav_guard = Some(liked_songs);
        *pl_guard = Some(playlists);
        *pinned_guard = Some(pinned_artists);
        *meta_guard = Some(sync_meta);
    }

    enqueue_write(get_fav_file(), fav_json);
    enqueue_write(get_playlists_file(), pl_json);
    enqueue_write(get_pinned_artists_file(), pinned_json);
    enqueue_write(get_sync_meta_file(), meta_json);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_playlist_name_validation() {
        assert!(validate_playlist_name("   \n\t ").is_err());

        let exact_max = "a".repeat(MAX_PLAYLIST_NAME_CHARS);
        assert_eq!(validate_playlist_name(&exact_max).unwrap(), exact_max);

        let too_long = "a".repeat(MAX_PLAYLIST_NAME_CHARS + 1);
        assert!(validate_playlist_name(&too_long).is_err());

        assert_eq!(
            validate_playlist_name("  Chill   Vibes  ").unwrap(),
            "Chill Vibes"
        );
        assert_eq!(
            clamp_imported_playlist_name(&"x".repeat(MAX_PLAYLIST_NAME_CHARS + 20)).chars().count(),
            MAX_PLAYLIST_NAME_CHARS
        );
    }
}
