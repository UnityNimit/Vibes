import type {
  DailyUsageDevices,
  FriendListeningStats,
  FriendWithPresence,
  HistoryItemSnapshot,
  ShowcaseAlbum,
  ShowcaseArtist,
  ShowcasePlaylist,
  SongSnapshot,
} from './types';

export const MAX_FRIENDS = 200;
export const MAX_OUTGOING_REQUESTS = 50;
export const MAX_HISTORY_ITEMS = 250;
export const MAX_PLAY_COUNTS = 400;
export const MAX_USAGE_DAYS = 1825;
export const MAX_SHOWCASE_ARTISTS = 24;
export const MAX_SHOWCASE_ALBUMS = 24;
export const MAX_SHOWCASE_PLAYLISTS = 15;
export const MAX_SHOWCASE_TRACKS_PER_PLAYLIST = 40;
export const FRIEND_CODE_REGEX = /^[A-Z2-9]{6}$/;
export const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const DEVICE_ID_REGEX = /^[A-Za-z0-9_-]{3,48}$/;

export function emptyPublicPresence(updatedAt = 0, ghostMode = false): FriendWithPresence['presence'] {
  return {
    online: false,
    ghostMode,
    song: null,
    isPlaying: false,
    jamCode: null,
    updatedAt,
  };
}

export function isQuotaOrTransientDoError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('Exceeded allowed volume') ||
    msg.includes('free tier') ||
    msg.includes('overloaded') ||
    msg.includes('Durable Object')
  );
}

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export function jsonOk(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

export function jsonError(message: string, status = 400): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

export function normalizeFriendCode(raw: string): string | null {
  const clean = raw.trim().replace(/^#/, '').toUpperCase();
  return FRIEND_CODE_REGEX.test(clean) ? clean : null;
}

export function clampText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

export function sanitizeThumbUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (clean.startsWith('https://') || clean.startsWith('http://')) {
    return clean.slice(0, 512);
  }
  return '';
}

export function sanitizeSongSnapshot(raw: unknown): SongSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = clampText(obj.id, 64);
  const title = clampText(obj.title, 160);
  if (!id || !title) return null;
  const out: SongSnapshot = {
    id,
    title,
    artist: clampText(obj.artist, 120) || 'Unknown Artist',
    album: clampText(obj.album, 120),
    duration: clampText(obj.duration, 20),
    thumb: sanitizeThumbUrl(obj.thumb),
  };
  const artistId = clampText(obj.artist_id, 64);
  if (artistId) out.artist_id = artistId;
  const albumId = clampText(obj.album_id, 64);
  if (albumId) out.album_id = albumId;
  return out;
}

export function sanitizeJamCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase();
  if (/^[A-Z0-9]{4,12}$/.test(clean)) {
    return clean;
  }
  return null;
}

export function sanitizeHistoryList(raw: unknown): HistoryItemSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, HistoryItemSnapshot>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const song = sanitizeSongSnapshot(obj.song);
    if (!song) continue;
    const playedAt =
      typeof obj.playedAt === 'number' && Number.isFinite(obj.playedAt) && obj.playedAt > 0
        ? Math.floor(obj.playedAt)
        : 0;
    const playCount =
      typeof obj.playCount === 'number' && Number.isFinite(obj.playCount) && obj.playCount >= 1
        ? Math.floor(obj.playCount)
        : 1;
    const existing = byId.get(song.id);
    if (!existing) {
      byId.set(song.id, { song, playedAt, playCount });
    } else {
      const winnerSong = playedAt >= existing.playedAt ? song : existing.song;
      byId.set(song.id, {
        song: winnerSong,
        playedAt: Math.max(existing.playedAt, playedAt),
        playCount: Math.max(existing.playCount, playCount),
      });
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.playedAt - a.playedAt)
    .slice(0, MAX_HISTORY_ITEMS);
}

export function mergeHistoryLists(
  base: HistoryItemSnapshot[],
  incoming: HistoryItemSnapshot[]
): HistoryItemSnapshot[] {
  return sanitizeHistoryList([...base, ...incoming]);
}

export function sanitizeUsageDevices(raw: unknown): DailyUsageDevices {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: DailyUsageDevices = {};
  const dateEntries = Object.entries(raw as Record<string, unknown>)
    .filter(([dateKey]) => DATE_KEY_REGEX.test(dateKey))
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, MAX_USAGE_DAYS);

  for (const [dateKey, devMapRaw] of dateEntries) {
    if (!devMapRaw || typeof devMapRaw !== 'object' || Array.isArray(devMapRaw)) continue;
    const devMap: Record<string, number> = {};
    let devCount = 0;
    for (const [devId, secsRaw] of Object.entries(devMapRaw as Record<string, unknown>)) {
      if (!DEVICE_ID_REGEX.test(devId)) continue;
      if (typeof secsRaw !== 'number' || !Number.isFinite(secsRaw) || secsRaw <= 0) continue;
      devMap[devId] = Math.min(86400, Math.floor(secsRaw));
      devCount += 1;
      if (devCount >= 24) break;
    }
    if (Object.keys(devMap).length > 0) {
      result[dateKey] = devMap;
    }
  }
  return result;
}

export function mergeUsageDevices(
  base: DailyUsageDevices,
  incoming: DailyUsageDevices
): DailyUsageDevices {
  const merged: DailyUsageDevices = {};
  for (const source of [base, incoming]) {
    for (const [dateKey, devMap] of Object.entries(source)) {
      if (!DATE_KEY_REGEX.test(dateKey) || !devMap || typeof devMap !== 'object') continue;
      const target = (merged[dateKey] ??= {});
      for (const [devId, secs] of Object.entries(devMap)) {
        if (!DEVICE_ID_REGEX.test(devId) || typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0) {
          continue;
        }
        const clamped = Math.min(86400, Math.floor(secs));
        target[devId] = Math.max(target[devId] ?? 0, clamped);
      }
    }
  }
  return sanitizeUsageDevices(merged);
}

export function sanitizePlayCounts(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const pairs: Array<[string, number]> = [];
  for (const [songId, countRaw] of Object.entries(raw as Record<string, unknown>)) {
    const cleanId = clampText(songId, 64);
    if (!cleanId) continue;
    if (typeof countRaw !== 'number' || !Number.isFinite(countRaw) || countRaw < 1) continue;
    pairs.push([cleanId, Math.floor(countRaw)]);
  }
  pairs.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(pairs.slice(0, MAX_PLAY_COUNTS));
}

export function mergePlayCounts(
  base: Record<string, number>,
  incoming: Record<string, number>
): Record<string, number> {
  const merged: Record<string, number> = { ...base };
  for (const [songId, count] of Object.entries(incoming)) {
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 1) continue;
    merged[songId] = Math.max(merged[songId] ?? 0, Math.floor(count));
  }
  return sanitizePlayCounts(merged);
}

export interface DesktopTokenProxyPayload {
  grantType?: unknown;
  clientId?: unknown;
  code?: unknown;
  codeVerifier?: unknown;
  redirectUri?: unknown;
  refreshToken?: unknown;
}

export function buildDesktopTokenExchangeParams(
  payload: DesktopTokenProxyPayload,
  allowedClientIds: string[],
  clientSecret: string,
  expectedDesktopClientId?: string
): { error?: string; params?: Record<string, string> } {
  const secret = clientSecret.trim();
  if (!secret) {
    return { error: 'Google Desktop OAuth secret is not configured on worker' };
  }
  const clientId = typeof payload.clientId === 'string' ? payload.clientId.trim() : '';
  if (!clientId) {
    return { error: 'Missing clientId' };
  }
  const expectedId = expectedDesktopClientId?.trim();
  if (expectedId ? clientId !== expectedId : !allowedClientIds.includes(clientId)) {
    return { error: 'Client ID is not allowed' };
  }
  const grantType = typeof payload.grantType === 'string' ? payload.grantType.trim() : '';
  if (grantType === 'authorization_code') {
    const code = typeof payload.code === 'string' ? payload.code.trim() : '';
    const codeVerifier = typeof payload.codeVerifier === 'string' ? payload.codeVerifier.trim() : '';
    const redirectUri = typeof payload.redirectUri === 'string' ? payload.redirectUri.trim() : '';
    if (!code || !codeVerifier || !redirectUri) {
      return { error: 'Missing authorization code parameters' };
    }
    if (!redirectUri.startsWith('http://127.0.0.1:') && !redirectUri.startsWith('http://localhost:')) {
      return { error: 'Invalid desktop redirect URI' };
    }
    return {
      params: {
        code,
        client_id: clientId,
        client_secret: secret,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      },
    };
  }
  if (grantType === 'refresh_token') {
    const refreshToken = typeof payload.refreshToken === 'string' ? payload.refreshToken.trim() : '';
    if (!refreshToken) {
      return { error: 'Missing refreshToken' };
    }
    return {
      params: {
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: secret,
        grant_type: 'refresh_token',
      },
    };
  }
  return { error: 'Unsupported grantType' };
}

export function reconcileDownloadTotals(
  prevGithubTotal: number,
  prevPendingHits: number,
  nextGithubTotalRaw: number
): { githubTotal: number; pendingHits: number; total: number } {
  const safePrevGithub = Math.max(0, Math.floor(prevGithubTotal));
  const safePrevPending = Math.max(0, Math.floor(prevPendingHits));
  const githubTotal = Math.max(safePrevGithub, Math.floor(nextGithubTotalRaw));
  const delta = githubTotal - safePrevGithub;
  const pendingHits = delta > 0 ? Math.max(0, safePrevPending - delta) : safePrevPending;
  return {
    githubTotal,
    pendingHits,
    total: githubTotal + pendingHits,
  };
}

export function sanitizeShowcaseArtists(raw: unknown): ShowcaseArtist[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ShowcaseArtist[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const browseId = clampText(obj.browseId ?? obj.browse_id, 64);
    const name = clampText(obj.name, 120);
    if (!browseId || !name || seen.has(browseId)) continue;
    seen.add(browseId);
    out.push({
      browseId,
      name,
      thumb: sanitizeThumbUrl(obj.thumb),
      subscribers: clampText(obj.subscribers, 48),
    });
    if (out.length >= MAX_SHOWCASE_ARTISTS) break;
  }
  return out;
}

export function sanitizeShowcaseAlbums(raw: unknown): ShowcaseAlbum[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ShowcaseAlbum[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const browseId = clampText(obj.browseId ?? obj.browse_id, 64);
    const title = clampText(obj.title ?? obj.name, 140);
    if (!browseId || !title || seen.has(browseId)) continue;
    seen.add(browseId);
    const rawCount = typeof obj.trackCount === 'number' && Number.isFinite(obj.trackCount)
      ? Math.max(0, Math.floor(obj.trackCount))
      : Array.isArray(obj.tracks)
        ? obj.tracks.length
        : 0;
    out.push({
      browseId,
      title,
      artist: clampText(obj.artist, 120) || 'Unknown Artist',
      year: clampText(obj.year, 16),
      thumb: sanitizeThumbUrl(obj.thumb ?? obj.cover_thumb),
      trackCount: rawCount,
    });
    if (out.length >= MAX_SHOWCASE_ALBUMS) break;
  }
  return out;
}

export function sanitizeShowcasePlaylists(raw: unknown): ShowcasePlaylist[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ShowcasePlaylist[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = clampText(obj.id, 64);
    const name = clampText(obj.name, 120);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);

    const tracksRaw = Array.isArray(obj.tracks) ? obj.tracks : [];
    const tracks: SongSnapshot[] = [];
    for (const tr of tracksRaw) {
      const clean = sanitizeSongSnapshot(tr);
      if (clean) tracks.push(clean);
      if (tracks.length >= MAX_SHOWCASE_TRACKS_PER_PLAYLIST) break;
    }

    const coverThumb =
      sanitizeThumbUrl(obj.coverThumb ?? obj.cover_thumb) ||
      tracks.find((t) => Boolean(t.thumb))?.thumb ||
      '';
    const rawCount = typeof obj.songCount === 'number' && Number.isFinite(obj.songCount)
      ? Math.max(tracks.length, Math.floor(obj.songCount))
      : tracks.length;
    const browseId = clampText(obj.browseId ?? obj.browse_id, 64);
    out.push({
      id,
      name,
      ...(browseId ? { browseId } : {}),
      coverThumb,
      songCount: rawCount,
      tracks,
    });
    if (out.length >= MAX_SHOWCASE_PLAYLISTS) break;
  }
  return out;
}

export function buildFriendProfileDerivedData(
  history: HistoryItemSnapshot[],
  playCounts: Record<string, number>,
  usageDevices: DailyUsageDevices,
  nowMs = Date.now()
): {
  stats: FriendListeningStats;
  topSongs: Array<{ song: SongSnapshot; playCount: number }>;
  recentlyPlayed: HistoryItemSnapshot[];
} {
  const byId = new Map<string, { song: SongSnapshot; playCount: number; playedAt: number }>();
  for (const item of history) {
    const count = Math.max(item.playCount || 1, playCounts[item.song.id] || 1);
    const existing = byId.get(item.song.id);
    if (!existing || count > existing.playCount) {
      byId.set(item.song.id, { song: item.song, playCount: count, playedAt: item.playedAt });
    }
  }

  const topSongs = Array.from(byId.values())
    .sort((a, b) => b.playCount - a.playCount || b.playedAt - a.playedAt)
    .slice(0, 12)
    .map(({ song, playCount }) => ({ song, playCount }));

  const artistAgg = new Map<string, { name: string; plays: number; thumb?: string }>();
  let totalPlays = 0;
  for (const entry of byId.values()) {
    totalPlays += entry.playCount;
    const rawArtist = (entry.song.artist || 'Unknown Artist').split(',')[0].trim() || 'Unknown Artist';
    const key = rawArtist.toLowerCase();
    const prev = artistAgg.get(key);
    if (prev) {
      prev.plays += entry.playCount;
      if (!prev.thumb && entry.song.thumb) prev.thumb = entry.song.thumb;
    } else {
      artistAgg.set(key, { name: rawArtist, plays: entry.playCount, thumb: entry.song.thumb || undefined });
    }
  }

  const weekCutoff = new Date(nowMs - 6 * 86_400_000).toISOString().slice(0, 10);
  let totalSecondsAllTime = 0;
  let totalSecondsWeek = 0;
  for (const [dateKey, devMap] of Object.entries(usageDevices)) {
    let daySum = 0;
    for (const secs of Object.values(devMap)) {
      if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0) {
        daySum += Math.min(86400, Math.floor(secs));
      }
    }
    daySum = Math.min(86400, daySum);
    totalSecondsAllTime += daySum;
    if (dateKey >= weekCutoff) {
      totalSecondsWeek += daySum;
    }
  }

  const topArtists = Array.from(artistAgg.values())
    .sort((a, b) => b.plays - a.plays)
    .slice(0, 8);

  return {
    stats: {
      totalSecondsAllTime,
      totalSecondsWeek,
      uniqueArtists: artistAgg.size,
      totalPlays,
      topArtists,
    },
    topSongs,
    recentlyPlayed: history.slice(0, 20),
  };
}
