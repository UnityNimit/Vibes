export interface Song {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: string;
  thumb: string;
  artist_id?: string | null;
  album_id?: string | null;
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
  kind?: string;
  browse_id?: string | null;
  artist?: string | null;
  year?: string | null;
  cover_thumb?: string | null;
}

export interface PinnedArtist {
  browse_id: string;
  name: string;
  thumb: string;
  subscribers: string;
  pinned_at: number;
}

export interface ArtistPreview {
  browse_id: string;
  name: string;
  thumb: string;
  subtitle: string;
}

export interface AlbumPreview {
  browse_id: string;
  title: string;
  artist: string;
  artist_id?: string | null;
  year: string;
  thumb: string;
  kind: string;
}

export interface PlaylistPreview {
  browse_id: string;
  title: string;
  subtitle: string;
  thumb: string;
}

export interface TopSearchResult {
  kind: 'artist' | 'album' | 'playlist' | 'song';
  id: string;
  title: string;
  subtitle: string;
  thumb: string;
  song?: Song | null;
}

export type RichSearchScope = 'all' | 'songs' | 'artists' | 'albums' | 'playlists';

export interface RichSearchResult {
  top_result?: TopSearchResult | null;
  songs: Song[];
  artists: ArtistPreview[];
  albums: AlbumPreview[];
  playlists: PlaylistPreview[];
  songs_continuation?: string | null;
  artists_continuation?: string | null;
  albums_continuation?: string | null;
  playlists_continuation?: string | null;
  scope: string;
}

export interface ArtistDetail {
  browse_id: string;
  name: string;
  description: string;
  thumb: string;
  subscribers: string;
  monthly_listeners: string;
  top_songs: Song[];
  top_songs_browse_id?: string | null;
  albums: AlbumPreview[];
  singles: AlbumPreview[];
  featured_on: PlaylistPreview[];
  similar_artists: ArtistPreview[];
}

export interface AlbumDetail {
  browse_id: string;
  title: string;
  artist: string;
  artist_id?: string | null;
  year: string;
  kind: string;
  track_count_text: string;
  duration_text: string;
  description: string;
  thumb: string;
  tracks: Song[];
  other_versions: AlbumPreview[];
}

export interface PlaylistDetail {
  browse_id: string;
  title: string;
  author: string;
  subtitle: string;
  description: string;
  thumb: string;
  tracks: Song[];
  continuation_token?: string | null;
}

export interface SongVideoHighlight {
  song_id: string;
  video_id: string;
  stream_url: string;
  start_secs: number;
  end_secs: number;
  duration_secs: number;
  width: number;
  height: number;
  source: string;
}

export interface MoodCategory {
  title: string;
  params: string;
  color_hex?: string | null;
}

export interface CuratedPlaylistsShelf {
  title: string;
  playlists: PlaylistPreview[];
}

export interface CuratedPlaylistsPage {
  selected_title: string;
  selected_params: string;
  moods: MoodCategory[];
  shelves: CuratedPlaylistsShelf[];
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
  pinned_artists?: PinnedArtist[];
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
  shareProfile?: boolean;
}

export interface ShowcaseArtist {
  browseId: string;
  name: string;
  thumb: string;
  subscribers?: string;
}

export interface ShowcaseAlbum {
  browseId: string;
  title: string;
  artist: string;
  year?: string;
  thumb: string;
  trackCount: number;
}

export interface ShowcasePlaylist {
  id: string;
  name: string;
  browseId?: string;
  coverThumb: string;
  songCount: number;
  tracks: Song[];
}

export interface FriendListeningStats {
  totalSecondsAllTime: number;
  totalSecondsWeek: number;
  uniqueArtists: number;
  totalPlays: number;
  topArtists: Array<{ name: string; plays: number; thumb?: string }>;
}

export interface FriendProfileData {
  friend: SocialUserProfile;
  presence: FriendPresence;
  shareProfile: boolean;
  isGhost: boolean;
  stats: FriendListeningStats;
  topSongs: Array<{ song: Song; playCount: number }>;
  recentlyPlayed: Array<{ song: Song; playedAt: number; playCount: number }>;
  pinnedArtists: ShowcaseArtist[];
  playlists: ShowcasePlaylist[];
  savedAlbums: ShowcaseAlbum[];
  updatedAt: number;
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
