export interface Env {
  DB: D1Database;
  USER_PRESENCE: DurableObjectNamespace;
  JAM_ROOM: DurableObjectNamespace;
  ALLOWED_GOOGLE_CLIENT_IDS?: string;
  GOOGLE_DESKTOP_CLIENT_ID?: string;
  GOOGLE_DESKTOP_CLIENT_SECRET?: string;
  PRESENCE_TTL_SECONDS?: string;
  JWT_SECRET?: string;
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
}

export interface SongSnapshot {
  id: string;
  title: string;
  artist: string;
  album?: string;
  duration?: string;
  thumb?: string;
  artist_id?: string | null;
  album_id?: string | null;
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
  tracks: SongSnapshot[];
}

export interface FriendListeningStats {
  totalSecondsAllTime: number;
  totalSecondsWeek: number;
  uniqueArtists: number;
  totalPlays: number;
  topArtists: Array<{ name: string; plays: number; thumb?: string }>;
}

export interface FriendProfileResponse {
  friend: UserProfile;
  presence: FriendWithPresence['presence'];
  shareProfile: boolean;
  isGhost: boolean;
  stats: FriendListeningStats;
  topSongs: Array<{ song: SongSnapshot; playCount: number }>;
  recentlyPlayed: HistoryItemSnapshot[];
  pinnedArtists: ShowcaseArtist[];
  playlists: ShowcasePlaylist[];
  savedAlbums: ShowcaseAlbum[];
  updatedAt: number;
}

export interface HistoryItemSnapshot {
  song: SongSnapshot;
  playedAt: number;
  playCount: number;
}

export type DailyUsageDevices = Record<string, Record<string, number>>;

export interface UserHistoryPayload {
  history: HistoryItemSnapshot[];
  dailyUsageDevices: DailyUsageDevices;
  playCounts: Record<string, number>;
  updatedAt: number;
}

export interface PresenceState {
  online: boolean;
  song: SongSnapshot | null;
  isPlaying: boolean;
  jamCode: string | null;
  shareListening: boolean;
  updatedAt: number;
  expiresAt: number;
}

export interface UserProfile {
  sub: string;
  friendCode: string;
  displayName: string;
  picture: string;
  isGuest: boolean;
  shareListening: boolean;
  allowJoinRequests: boolean;
  shareProfile?: boolean;
}

export interface SessionClaims {
  sub: string;
  name: string;
  picture: string;
  isGuest: boolean;
  friendCode: string;
  iat: number;
  exp: number;
}

export interface FriendWithPresence {
  sub: string;
  friendCode: string;
  displayName: string;
  picture: string;
  isGuest: boolean;
  presence: {
    online: boolean;
    ghostMode?: boolean;
    song: SongSnapshot | null;
    isPlaying: boolean;
    jamCode: string | null;
    updatedAt: number;
  };
}

export interface PendingFriendRequestItem {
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
  kind?: 'join_request' | 'jam_invite';
  roomCode?: string | null;
  songTitle?: string | null;
  createdAt: number;
  expiresAt: number;
}

export type WsServerEvent =
  | { type: 'PONG'; t: number }
  | { type: 'FRIENDS_SNAPSHOT'; friends: Array<{ sub: string; presence: FriendWithPresence['presence'] }> }
  | { type: 'FRIEND_PRESENCE'; sub: string; presence: FriendWithPresence['presence'] }
  | { type: 'FRIEND_REQUEST'; request: PendingFriendRequestItem }
  | { type: 'FRIEND_ACCEPTED'; friend: UserProfile }
  | { type: 'FRIEND_REMOVED'; sub: string }
  | { type: 'JOIN_REQUEST'; request: PendingJoinRequest }
  | { type: 'JOIN_ACCEPTED'; fromSub: string; fromName: string; fromPicture: string; roomCode: string; requestId: string }
  | { type: 'JOIN_DECLINED'; fromSub: string; requestId: string };
