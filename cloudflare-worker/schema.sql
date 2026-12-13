-- Vibes Social Graph Schema (Cloudflare D1 / SQLite)
-- High-frequency ephemeral presence never hits D1; it runs in UserPresenceDO at the edge.

CREATE TABLE IF NOT EXISTS users (
  sub TEXT PRIMARY KEY,
  friend_code TEXT UNIQUE NOT NULL,
  email TEXT,
  display_name TEXT NOT NULL,
  picture TEXT NOT NULL DEFAULT '',
  is_guest INTEGER NOT NULL DEFAULT 0,
  share_listening INTEGER NOT NULL DEFAULT 1,
  allow_join_requests INTEGER NOT NULL DEFAULT 1,
  presence_json TEXT NOT NULL DEFAULT '',
  presence_updated_at INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS join_requests (
  request_id TEXT PRIMARY KEY,
  to_sub TEXT NOT NULL,
  from_sub TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_picture TEXT NOT NULL DEFAULT '',
  from_friend_code TEXT NOT NULL DEFAULT '',
  from_is_guest INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | declined
  room_code TEXT,
  song_title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE(to_sub, from_sub)
);

CREATE INDEX IF NOT EXISTS idx_join_requests_to ON join_requests(to_sub, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_join_requests_from ON join_requests(from_sub, status, expires_at);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_sub TEXT NOT NULL,
  to_sub TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | declined
  created_at INTEGER NOT NULL,
  UNIQUE(from_sub, to_sub)
);

CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_sub, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_sub, status);

CREATE TABLE IF NOT EXISTS friendships (
  user_sub TEXT NOT NULL,
  friend_sub TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_sub, friend_sub)
);

CREATE INDEX IF NOT EXISTS idx_friendships_user ON friendships(user_sub, created_at DESC);

CREATE TABLE IF NOT EXISTS jam_rooms (
  room_code TEXT PRIMARY KEY,
  host_sub TEXT NOT NULL,
  state_json TEXT NOT NULL,
  members_version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jam_room_members (
  room_code TEXT NOT NULL,
  sub TEXT NOT NULL,
  name TEXT NOT NULL,
  picture TEXT NOT NULL DEFAULT '',
  is_guest INTEGER NOT NULL DEFAULT 1,
  device TEXT NOT NULL DEFAULT 'other',
  role TEXT NOT NULL DEFAULT 'guest',
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (room_code, sub)
);

CREATE INDEX IF NOT EXISTS idx_jam_members_room ON jam_room_members(room_code, last_seen_at);

CREATE TABLE IF NOT EXISTS jam_room_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code TEXT NOT NULL,
  from_sub TEXT NOT NULL,
  to_sub TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jam_events_room_id ON jam_room_events(room_code, id);

CREATE TABLE IF NOT EXISTS user_history (
  sub TEXT PRIMARY KEY,
  history_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT NOT NULL DEFAULT '{}',
  play_counts_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS download_asset_hwm (
  asset_key TEXT PRIMARY KEY,
  release_tag TEXT NOT NULL DEFAULT '',
  asset_name TEXT NOT NULL DEFAULT '',
  max_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS download_counter_state (
  id INTEGER PRIMARY KEY,
  confirmed_github_total INTEGER NOT NULL DEFAULT 0,
  pending_hits INTEGER NOT NULL DEFAULT 0,
  last_sync_at INTEGER NOT NULL DEFAULT 0,
  github_etag TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_profile_showcase (
  sub TEXT PRIMARY KEY,
  share_profile INTEGER NOT NULL DEFAULT 1,
  pinned_artists_json TEXT NOT NULL DEFAULT '[]',
  playlists_json TEXT NOT NULL DEFAULT '[]',
  saved_albums_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
);
