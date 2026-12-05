import type {
  HistoryItem,
  ArtistAffinity,
  UserTasteProfile,
  DailyUsageDevices,
  UsageRange,
  UsageChartPoint,
} from './types';
import type { Song } from '../types';
import { cleanArtistName } from '../utils';

const TASTE_STORAGE_KEY = 'vibes_user_taste_v2';
const USAGE_DEVICE_ID_KEY = 'vibes_usage_device_id_v1';
const MAX_HISTORY_ITEMS = 250;
const MAX_PLAYCOUNT_ENTRIES = 400;
const MAX_ARTIST_AFFINITIES = 250;
const MAX_USAGE_DAYS = 1825;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function toLocalDateKey(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseLocalDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function getOrCreateUsageDeviceId(): string {
  if (typeof window === 'undefined') return 'dev_ssr';
  try {
    const existing = localStorage.getItem(USAGE_DEVICE_ID_KEY)?.trim();
    if (existing && /^[A-Za-z0-9_-]{3,48}$/.test(existing)) {
      return existing;
    }
    const bytes = new Uint8Array(8);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const created = `dev_${hex}`;
    localStorage.setItem(USAGE_DEVICE_ID_KEY, created);
    return created;
  } catch {
    return 'dev_local';
  }
}

function mergeUsageDeviceMaps(a: DailyUsageDevices, b: DailyUsageDevices): DailyUsageDevices {
  const merged: DailyUsageDevices = {};
  for (const src of [a, b]) {
    if (!src || typeof src !== 'object') continue;
    for (const [dateKey, devMap] of Object.entries(src)) {
      if (!DATE_KEY_RE.test(dateKey) || !devMap || typeof devMap !== 'object') continue;
      const bucket = (merged[dateKey] ??= {});
      for (const [devId, secsRaw] of Object.entries(devMap)) {
        if (!/^[A-Za-z0-9_-]{3,48}$/.test(devId)) continue;
        if (typeof secsRaw !== 'number' || !Number.isFinite(secsRaw) || secsRaw <= 0) continue;
        const clamped = Math.min(86400, Math.floor(secsRaw));
        bucket[devId] = Math.max(bucket[devId] ?? 0, clamped);
      }
    }
  }
  const keys = Object.keys(merged).sort((x, y) => y.localeCompare(x));
  if (keys.length <= MAX_USAGE_DAYS) return merged;
  const trimmed: DailyUsageDevices = {};
  for (let i = 0; i < MAX_USAGE_DAYS; i++) {
    trimmed[keys[i]] = merged[keys[i]];
  }
  return trimmed;
}

export class TasteProfileStore {
  history = $state<HistoryItem[]>([]);
  playCounts = $state<Record<string, number>>({});
  artistAffinities = $state<Record<string, ArtistAffinity>>({});
  recentSearches = $state<string[]>([]);
  dailyUsageDevices = $state<DailyUsageDevices>({});
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private isDirty = false;
  private usageDeviceId = 'dev_local';
  private usageTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;
  private lastTickWasAudio = false;
  private unsavedUsageSecs = 0;
  private unsyncedUsageSecs = 0;
  private lastLibraryUsageSyncSecs = 0;
  private isAudioPlayingFn: () => boolean = () => false;

  constructor() {
    if (typeof window !== 'undefined') {
      this.usageDeviceId = getOrCreateUsageDeviceId();
      try {
        this.hydrate();
      } catch (_) {}
      const flush = () => {
        this.tickUsageClock();
        if (this.isDirty || this.unsavedUsageSecs > 0) {
          this.persistNow(false);
        }
      };
      window.addEventListener('pagehide', flush);
      document.addEventListener('visibilitychange', () => {
        this.tickUsageClock();
        if (document.visibilityState === 'hidden') flush();
      });
      this.startUsageTracking();
    }
  }

  attachPlaybackChecker(fn: () => boolean) {
    this.isAudioPlayingFn = fn;
  }

  notifyPlaybackTransition() {
    this.tickUsageClock();
  }

  private startUsageTracking() {
    if (this.usageTimer || typeof window === 'undefined') return;
    this.lastTickMs = Date.now();
    this.usageTimer = setInterval(() => {
      this.tickUsageClock();
    }, 1000);
  }

  private tickUsageClock() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const now = Date.now();
    if (!this.lastTickMs) {
      this.lastTickMs = now;
      return;
    }
    const elapsedMs = now - this.lastTickMs;
    const wholeSecs = Math.floor(elapsedMs / 1000);
    if (wholeSecs < 1) return;

    // Advance clock cleanly by whole seconds consumed so sub-second drift stays zero
    this.lastTickMs += wholeSecs * 1000;
    const isVisible = document.visibilityState === 'visible';
    const isAudioPlaying = this.isAudioPlayingFn();

    if (!isVisible && !isAudioPlaying && !this.lastTickWasAudio) {
      this.lastTickWasAudio = false;
      return;
    }

    // Protect against system suspend/sleep jumps while still crediting background audio ticks
    const maxCap = isAudioPlaying || this.lastTickWasAudio ? 300 : 5;
    const delta = Math.min(wholeSecs, maxCap);
    this.lastTickWasAudio = isAudioPlaying;
    if (delta <= 0) return;

    const todayKey = toLocalDateKey(new Date(now));
    const dayBucket = { ...(this.dailyUsageDevices[todayKey] || {}) };
    const nextVal = Math.min(86400, (dayBucket[this.usageDeviceId] || 0) + delta);
    if (nextVal === dayBucket[this.usageDeviceId]) return;

    dayBucket[this.usageDeviceId] = nextVal;
    this.dailyUsageDevices = {
      ...this.dailyUsageDevices,
      [todayKey]: dayBucket,
    };

    this.unsavedUsageSecs += delta;
    this.unsyncedUsageSecs += delta;
    this.lastLibraryUsageSyncSecs += delta;

    if (this.unsavedUsageSecs >= 15) {
      this.unsavedUsageSecs = 0;
      // Trigger Drive sync roughly every 5m of cumulative usage; localStorage every 15s
      const shouldEmitLibrary = this.lastLibraryUsageSyncSecs >= 300;
      if (shouldEmitLibrary) this.lastLibraryUsageSyncSecs = 0;
      this.persistNow(shouldEmitLibrary);
    }

    if (this.unsyncedUsageSecs >= 30) {
      this.unsyncedUsageSecs = 0;
      window.dispatchEvent(new CustomEvent('vibes:history-sync-needed'));
    }
  }

  private sanitizeThumb(url?: string): string {
    if (!url) return '';
    if (url.includes('/maxresdefault.jpg')) {
      return url.replace('/maxresdefault.jpg', '/hq720.jpg');
    }
    return url;
  }

  hydrate() {
    try {
      const raw = localStorage.getItem(TASTE_STORAGE_KEY);
      if (raw) {
        const parsed: UserTasteProfile = JSON.parse(raw);
        this.history = (parsed.history || []).map(h => ({
          ...h,
          song: h.song ? { ...h.song, thumb: this.sanitizeThumb(h.song.thumb) } : h.song
        }));
        this.playCounts = parsed.playCounts || {};
        this.artistAffinities = parsed.artistAffinities || {};
        this.recentSearches = parsed.recentSearches || [];
        this.dailyUsageDevices = mergeUsageDeviceMaps({}, parsed.dailyUsageDevices || {});
      }
    } catch (e) {
      console.error('[TasteProfile] Hydration error:', e);
    }
  }

  private pruneMaps() {
    const affinityEntries = Object.entries(this.artistAffinities);
    if (affinityEntries.length > MAX_ARTIST_AFFINITIES) {
      affinityEntries.sort((a, b) => b[1].score - a[1].score || b[1].lastInteracted - a[1].lastInteracted);
      this.artistAffinities = Object.fromEntries(affinityEntries.slice(0, MAX_ARTIST_AFFINITIES));
    }

    const playEntries = Object.entries(this.playCounts);
    if (playEntries.length > MAX_PLAYCOUNT_ENTRIES) {
      const keepIds = new Set(this.history.slice(0, MAX_HISTORY_ITEMS).map(h => h.song?.id).filter(Boolean));
      const kept: [string, number][] = [];
      for (const entry of playEntries) {
        if (keepIds.has(entry[0]) || entry[1] >= 2) {
          kept.push(entry);
        }
      }
      if (kept.length > MAX_PLAYCOUNT_ENTRIES) {
        kept.sort((a, b) => b[1] - a[1]);
        this.playCounts = Object.fromEntries(kept.slice(0, MAX_PLAYCOUNT_ENTRIES));
      } else {
        this.playCounts = Object.fromEntries(kept);
      }
    }

    if (this.history.length > MAX_HISTORY_ITEMS) {
      this.history = this.history.slice(0, MAX_HISTORY_ITEMS);
    }

    const dateKeys = Object.keys(this.dailyUsageDevices);
    if (dateKeys.length > MAX_USAGE_DAYS) {
      this.dailyUsageDevices = mergeUsageDeviceMaps(this.dailyUsageDevices, {});
    }
  }

  persistNow(emitLibraryChanged = true) {
    if (typeof window === 'undefined') return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.isDirty = false;
    this.unsavedUsageSecs = 0;
    try {
      this.pruneMaps();
      const data: UserTasteProfile = {
        history: this.history.slice(0, MAX_HISTORY_ITEMS),
        playCounts: this.playCounts,
        artistAffinities: this.artistAffinities,
        recentSearches: this.recentSearches.slice(0, 20),
        dailyUsageDevices: this.dailyUsageDevices,
      };
      localStorage.setItem(TASTE_STORAGE_KEY, JSON.stringify(data));
      if (emitLibraryChanged) {
        window.dispatchEvent(new CustomEvent('vibes:library-changed'));
      }
    } catch (e) {
      console.error('[TasteProfile] Persist error:', e);
    }
  }

  exportSnapshot(): UserTasteProfile {
    this.tickUsageClock();
    this.pruneMaps();
    return {
      history: this.history.slice(0, MAX_HISTORY_ITEMS),
      playCounts: { ...this.playCounts },
      artistAffinities: { ...this.artistAffinities },
      recentSearches: this.recentSearches.slice(0, 20),
      dailyUsageDevices: mergeUsageDeviceMaps(this.dailyUsageDevices, {}),
    };
  }

  private mergeHistoryEntries(local: HistoryItem[], remote: HistoryItem[]): HistoryItem[] {
    const byId = new Map<string, HistoryItem>();
    for (const item of [...local, ...remote]) {
      if (!item?.song?.id) continue;
      const cleanSong: Song = { ...item.song, thumb: this.sanitizeThumb(item.song.thumb) };
      const playedAt = typeof item.playedAt === 'number' && Number.isFinite(item.playedAt) ? item.playedAt : 0;
      const playCount = Math.max(1, Number(item.playCount) || 1);
      const existing = byId.get(cleanSong.id);
      if (!existing) {
        byId.set(cleanSong.id, { song: cleanSong, playedAt, playCount });
      } else {
        byId.set(cleanSong.id, {
          song: playedAt >= existing.playedAt ? cleanSong : existing.song,
          playedAt: Math.max(existing.playedAt, playedAt),
          playCount: Math.max(existing.playCount, playCount),
        });
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => b.playedAt - a.playedAt)
      .slice(0, MAX_HISTORY_ITEMS);
  }

  applyMergedSnapshot(merged: Partial<UserTasteProfile> | null | undefined) {
    if (!merged) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.isDirty = false;
    try {
      const remHistory = (merged.history || []).map((h) => ({
        ...h,
        song: h.song ? { ...h.song, thumb: this.sanitizeThumb(h.song.thumb) } : h.song
      }));
      this.history = this.mergeHistoryEntries(this.history, remHistory);
      const nextCounts: Record<string, number> = { ...this.playCounts };
      for (const [id, count] of Object.entries(merged.playCounts || {})) {
        nextCounts[id] = Math.max(nextCounts[id] || 0, Number(count) || 0);
      }
      this.playCounts = nextCounts;
      this.artistAffinities = { ...(merged.artistAffinities || {}), ...this.artistAffinities };
      for (const [k, remAff] of Object.entries(merged.artistAffinities || {})) {
        const cur = this.artistAffinities[k];
        if (cur) {
          this.artistAffinities[k] = {
            ...cur,
            score: Math.max(cur.score, remAff.score),
            playCount: Math.max(cur.playCount, remAff.playCount),
            lastInteracted: Math.max(cur.lastInteracted, remAff.lastInteracted),
          };
        }
      }
      if ((merged.recentSearches || []).length > 0 && this.recentSearches.length === 0) {
        this.recentSearches = merged.recentSearches || [];
      } else if ((merged.recentSearches || []).length > 0) {
        const seen = new Set(this.recentSearches.map((q) => q.toLowerCase()));
        const combined = [...this.recentSearches];
        for (const q of merged.recentSearches || []) {
          if (!seen.has(q.toLowerCase())) {
            seen.add(q.toLowerCase());
            combined.push(q);
          }
        }
        this.recentSearches = combined.slice(0, 20);
      }
      this.dailyUsageDevices = mergeUsageDeviceMaps(
        this.dailyUsageDevices,
        merged.dailyUsageDevices || {}
      );
      this.pruneMaps();
      if (typeof window !== 'undefined') {
        const data: UserTasteProfile = {
          history: this.history.slice(0, MAX_HISTORY_ITEMS),
          playCounts: this.playCounts,
          artistAffinities: this.artistAffinities,
          recentSearches: this.recentSearches.slice(0, 20),
          dailyUsageDevices: this.dailyUsageDevices,
        };
        localStorage.setItem(TASTE_STORAGE_KEY, JSON.stringify(data));
      }
    } catch (e) {
      console.error('[TasteProfile] Merge apply error:', e);
    }
  }

  mergeRemoteHistorySnapshot(remote: {
    history?: HistoryItem[];
    dailyUsageDevices?: DailyUsageDevices;
    playCounts?: Record<string, number>;
  } | null | undefined) {
    if (!remote) return;
    this.applyMergedSnapshot({
      history: remote.history || [],
      dailyUsageDevices: remote.dailyUsageDevices || {},
      playCounts: remote.playCounts || {},
    });
  }

  persist(immediate = false) {
    if (typeof window === 'undefined') return;
    if (immediate) {
      this.persistNow();
      return;
    }
    this.isDirty = true;
    if (this.persistTimer) return;
    // Debounce synchronous localStorage JSON serialization off interactive animation frames
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      const ric = (window as any).requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => void) | undefined;
      if (ric) {
        ric(() => this.persistNow(), { timeout: 1000 });
      } else {
        this.persistNow();
      }
    }, 1200);
  }

  recordPlay(song: Song) {
    if (!song || !song.id) return;

    // 1. Update play count
    const count = (this.playCounts[song.id] || 0) + 1;
    this.playCounts[song.id] = count;

    // 2. Update history
    const existingIdx = this.history.findIndex(h => h.song.id === song.id);
    if (existingIdx !== -1) {
      this.history[existingIdx].playedAt = Date.now();
      this.history[existingIdx].playCount = count;
      const [item] = this.history.splice(existingIdx, 1);
      this.history.unshift(item);
    } else {
      this.history.unshift({
        song,
        playedAt: Date.now(),
        playCount: count
      });
    }

    // 3. Update artist affinity score (+2)
    const cleanArt = cleanArtistName(song.artist, song.title, song.album);
    if (cleanArt) {
      const key = cleanArt.toLowerCase();
      const existing = this.artistAffinities[key] || {
        artist: cleanArt,
        score: 0,
        playCount: 0,
        likeCount: 0,
        lastInteracted: Date.now()
      };
      existing.score += 2;
      existing.playCount += 1;
      existing.lastInteracted = Date.now();
      this.artistAffinities[key] = existing;
    }

    this.persist();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:history-sync-needed'));
    }
  }

  recordLike(song: Song, isLiked: boolean) {
    if (!song) return;
    const cleanArt = cleanArtistName(song.artist, song.title, song.album);
    if (cleanArt) {
      const key = cleanArt.toLowerCase();
      const existing = this.artistAffinities[key] || {
        artist: cleanArt,
        score: 0,
        playCount: 0,
        likeCount: 0,
        lastInteracted: Date.now()
      };
      existing.score += isLiked ? 5 : -3;
      existing.likeCount += isLiked ? 1 : -1;
      existing.lastInteracted = Date.now();
      this.artistAffinities[key] = existing;
      this.persist();
    }
  }

  recordSave(song: Song) {
    if (!song) return;
    const cleanArt = cleanArtistName(song.artist, song.title, song.album);
    if (cleanArt) {
      const key = cleanArt.toLowerCase();
      const existing = this.artistAffinities[key] || {
        artist: cleanArt,
        score: 0,
        playCount: 0,
        likeCount: 0,
        lastInteracted: Date.now()
      };
      existing.score += 4;
      existing.lastInteracted = Date.now();
      this.artistAffinities[key] = existing;
      this.persist();
    }
  }

  recordSearch(query: string) {
    const clean = query.trim();
    if (!clean || clean.length < 2) return;
    this.recentSearches = [clean, ...this.recentSearches.filter(q => q.toLowerCase() !== clean.toLowerCase())].slice(0, 20);
    this.persist();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:history-sync-needed'));
    }
  }

  removeSearch(query: string) {
    const clean = query.trim().toLowerCase();
    this.recentSearches = this.recentSearches.filter(q => q.toLowerCase() !== clean);
    this.persist();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:history-sync-needed'));
    }
  }

  clearRecentSearches() {
    this.recentSearches = [];
    this.persist();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:history-sync-needed'));
    }
  }

  getTopArtists(limit = 5): string[] {
    return Object.values(this.artistAffinities)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(a => a.artist);
  }

  getFavoriteSeedSong(): Song | null {
    if (this.history.length > 0) {
      const sorted = [...this.history.slice(0, 30)].sort((a, b) => b.playCount - a.playCount);
      if (sorted.length > 0) return sorted[0].song;
    }
    return null;
  }

  getDailyUsageSeconds(dateKey: string): number {
    const devMap = this.dailyUsageDevices[dateKey];
    if (!devMap) return 0;
    let total = 0;
    for (const secs of Object.values(devMap)) {
      if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0) {
        total += secs;
      }
    }
    return total;
  }

  getUsageTotals(now: Date = new Date()): {
    todaySeconds: number;
    weekSeconds: number;
    monthSeconds: number;
    allTimeSeconds: number;
    activeDays: number;
  } {
    const todayKey = toLocalDateKey(now);
    const monthPrefix = todayKey.slice(0, 7);

    // Monday 00:00 of the current week
    const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dowOffset = (weekStart.getDay() + 6) % 7; // Mon=0..Sun=6
    weekStart.setDate(weekStart.getDate() - dowOffset);
    const weekStartKey = toLocalDateKey(weekStart);

    let todaySeconds = 0;
    let weekSeconds = 0;
    let monthSeconds = 0;
    let allTimeSeconds = 0;
    let activeDays = 0;

    for (const dateKey of Object.keys(this.dailyUsageDevices)) {
      const daySecs = this.getDailyUsageSeconds(dateKey);
      if (daySecs <= 0) continue;
      activeDays += 1;
      allTimeSeconds += daySecs;
      if (dateKey === todayKey) todaySeconds = daySecs;
      if (dateKey >= weekStartKey && dateKey <= todayKey) weekSeconds += daySecs;
      if (dateKey.startsWith(monthPrefix) && dateKey <= todayKey) monthSeconds += daySecs;
    }

    return { todaySeconds, weekSeconds, monthSeconds, allTimeSeconds, activeDays };
  }

  getUsageChartSeries(range: UsageRange, now: Date = new Date()): UsageChartPoint[] {
    const todayKey = toLocalDateKey(now);
    const shortDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    if (range === 'week') {
      const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dowOffset = (monday.getDay() + 6) % 7;
      monday.setDate(monday.getDate() - dowOffset);

      const points: UsageChartPoint[] = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        const key = toLocalDateKey(d);
        points.push({
          key,
          label: shortDays[i],
          fullLabel: `${shortDays[i]}, ${shortMonths[d.getMonth()]} ${d.getDate()}`,
          seconds: key > todayKey ? 0 : this.getDailyUsageSeconds(key),
          isToday: key === todayKey,
          isFuture: key > todayKey,
        });
      }
      return points;
    }

    if (range === 'month') {
      const year = now.getFullYear();
      const month = now.getMonth();
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const points: UsageChartPoint[] = [];
      for (let day = 1; day <= daysInMonth; day++) {
        const d = new Date(year, month, day);
        const key = toLocalDateKey(d);
        const showAxisLabel =
          day === 1 || day === 8 || day === 15 || day === 22 || day === daysInMonth;
        points.push({
          key,
          label: showAxisLabel ? String(day) : '',
          fullLabel: `${shortMonths[month]} ${day}`,
          seconds: key > todayKey ? 0 : this.getDailyUsageSeconds(key),
          isToday: key === todayKey,
          isFuture: key > todayKey,
        });
      }
      return points;
    }

    // All Time: dynamic granularity from earliest recorded day to today (minimum 7d window)
    const activeKeys = Object.keys(this.dailyUsageDevices)
      .filter((k) => DATE_KEY_RE.test(k) && k <= todayKey && this.getDailyUsageSeconds(k) > 0)
      .sort();
    const earliestRecorded = activeKeys[0] ? parseLocalDateKey(activeKeys[0]) : now;
    const minWindowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
    const startDate = earliestRecorded < minWindowStart ? earliestRecorded : minWindowStart;
    const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const totalDays = Math.max(
      7,
      Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1
    );

    if (totalDays <= 35) {
      const points: UsageChartPoint[] = [];
      for (let i = 0; i < totalDays; i++) {
        const d = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
        const key = toLocalDateKey(d);
        const showLabel =
          i === 0 || i === totalDays - 1 || (totalDays <= 14 ? i % 2 === 0 : i % 7 === 0);
        points.push({
          key,
          label: showLabel ? `${shortMonths[d.getMonth()]} ${d.getDate()}` : '',
          fullLabel: `${shortMonths[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`,
          seconds: this.getDailyUsageSeconds(key),
          isToday: key === todayKey,
        });
      }
      return points;
    }

    if (totalDays <= 180) {
      // Weekly buckets starting on Monday
      const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
      cursor.setDate(cursor.getDate() - ((cursor.getDay() + 6) % 7));
      const points: UsageChartPoint[] = [];
      while (cursor <= endDate) {
        const bucketStart = new Date(cursor);
        let bucketSecs = 0;
        for (let d = 0; d < 7; d++) {
          const cur = new Date(
            bucketStart.getFullYear(),
            bucketStart.getMonth(),
            bucketStart.getDate() + d
          );
          const k = toLocalDateKey(cur);
          if (k <= todayKey) bucketSecs += this.getDailyUsageSeconds(k);
        }
        const key = toLocalDateKey(bucketStart);
        points.push({
          key,
          label: `${shortMonths[bucketStart.getMonth()]} ${bucketStart.getDate()}`,
          fullLabel: `Week of ${shortMonths[bucketStart.getMonth()]} ${bucketStart.getDate()}`,
          seconds: bucketSecs,
          isToday: todayKey >= key && cursor.getTime() + 7 * 86_400_000 > endDate.getTime(),
        });
        cursor.setDate(cursor.getDate() + 7);
      }
      return points;
    }

    // Monthly buckets across multi-month/multi-year history
    const monthTotals = new Map<string, number>();
    for (const k of activeKeys) {
      const ym = k.slice(0, 7);
      monthTotals.set(ym, (monthTotals.get(ym) || 0) + this.getDailyUsageSeconds(k));
    }
    const points: UsageChartPoint[] = [];
    const curMonth = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
    const endMonth = new Date(endDate.getFullYear(), endDate.getMonth(), 1);
    while (curMonth <= endMonth) {
      const ym = `${curMonth.getFullYear()}-${String(curMonth.getMonth() + 1).padStart(2, '0')}`;
      const yrShort = String(curMonth.getFullYear()).slice(-2);
      points.push({
        key: ym,
        label: `${shortMonths[curMonth.getMonth()]} '${yrShort}`,
        fullLabel: `${shortMonths[curMonth.getMonth()]} ${curMonth.getFullYear()}`,
        seconds: monthTotals.get(ym) || 0,
        isToday: ym === todayKey.slice(0, 7),
      });
      curMonth.setMonth(curMonth.getMonth() + 1);
    }
    return points;
  }
}

export const tasteProfile = new TasteProfileStore();
