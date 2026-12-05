import type {
  DailyUsageDevices,
  FriendWithPresence,
  HistoryItemSnapshot,
  SongSnapshot,
} from './types';

export const MAX_FRIENDS = 200;
export const MAX_OUTGOING_REQUESTS = 50;
export const MAX_HISTORY_ITEMS = 250;
export const MAX_PLAY_COUNTS = 400;
export const MAX_USAGE_DAYS = 1825;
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
  return {
    id,
    title,
    artist: clampText(obj.artist, 120) || 'Unknown Artist',
    album: clampText(obj.album, 120),
    duration: clampText(obj.duration, 20),
    thumb: sanitizeThumbUrl(obj.thumb),
  };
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
