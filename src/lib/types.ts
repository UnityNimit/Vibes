export interface Song {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: string;
  thumb: string;
}

export interface SearchPage {
  songs: Song[];
  continuation_token?: string | null;
}

export interface StreamResult {
  url: string;
  is_cached: boolean;
  local_path?: string;
}

export interface LyricsResult {
  synced: string | null;
  plain: string | null;
}

export interface CacheItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: string;
  thumb: string;
  local_thumb?: string | null;
  file_size_bytes: number;
  cached_at: string;
}

export interface CacheStats {
  total_songs: number;
  total_size_mb: number;
}

export interface LyricLine {
  time: number; // in seconds
  text: string;
}

export interface Playlist {
  id: string;
  name: string;
  created_at: number;
  updated_at?: number;
  songs: Song[];
}

export interface GoogleUser {
  sub: string;
  email: string;
  name: string;
  picture: string;
}

export interface GoogleAuthStatus {
  signed_in: boolean;
  user: GoogleUser | null;
  auth_provider: string | null;
  last_synced_at: number | null;
  is_configured: boolean;
  needs_reauth: boolean;
}

export interface MobileOAuthPrep {
  is_configured: boolean;
  web_client_id: string;
  android_client_id: string;
  ios_client_id: string;
  auth_url: string;
  callback_scheme: string;
  state: string;
}

export interface SyncMergeOutcome {
  liked_songs: Song[];
  playlists: Playlist[];
  taste_profile_json: any;
  synced_at: number;
  changed_local: boolean;
  changed_remote: boolean;
}

export interface GoogleAuthProof {
  access_token: string;
  id_token?: string | null;
}

export interface SocialUserProfile {
  sub: string;
  friendCode: string;
  displayName: string;
  picture: string;
  isGuest: boolean;
  shareListening: boolean;
  allowJoinRequests: boolean;
}

export interface FriendPresence {
  online?: boolean;
  ghostMode?: boolean;
  song: Song | null;
  isPlaying: boolean;
  jamCode: string | null;
  updatedAt: number;
}

export interface FriendItem {
  sub: string;
  friendCode: string;
  displayName: string;
  picture: string;
  isGuest: boolean;
  presence: FriendPresence;
}

export interface PendingFriendRequest {
  id: string;
  fromSub: string;
  friendCode: string;
  displayName: string;
  picture: string;
  isGuest: boolean;
  createdAt: number;
}

export interface PendingJoinRequest {
  requestId: string;
  fromSub: string;
  fromName: string;
  fromPicture: string;
  fromFriendCode: string;
  fromIsGuest: boolean;
  createdAt: number;
  expiresAt: number;
  kind?: 'join_request' | 'jam_invite';
  roomCode?: string | null;
  songTitle?: string | null;
}

export type PlaybackSourceType = 'search' | 'liked' | 'saved' | 'playlist' | 'history';

export interface PlaybackContext {
  type: PlaybackSourceType;
  title: string;
  playlistId?: string;
  songs: Song[];
}
