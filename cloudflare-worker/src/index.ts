import { UserPresenceDO } from './userPresenceDO';
import { JamRoomDO } from './jamRoomDO';
import {
  generateRandomFriendCode,
  signSessionJwt,
  verifyGoogleAccessToken,
  verifyGoogleIdToken,
  verifySessionJwt,
} from './crypto';
import type {
  Env,
  FriendProfileResponse,
  FriendWithPresence,
  PendingFriendRequestItem,
  PendingJoinRequest,
  SessionClaims,
  UserProfile,
  WsServerEvent,
} from './types';
import {
  CORS_HEADERS,
  MAX_FRIENDS,
  MAX_OUTGOING_REQUESTS,
  buildDesktopTokenExchangeParams,
  buildFriendProfileDerivedData,
  clampText,
  emptyPublicPresence,
  isQuotaOrTransientDoError,
  jsonError,
  jsonOk,
  mergeHistoryLists,
  mergePlayCounts,
  mergeUsageDevices,
  normalizeFriendCode,
  reconcileDownloadTotals,
  sanitizeHistoryList,
  sanitizeJamCode,
  sanitizePlayCounts,
  sanitizeShowcaseAlbums,
  sanitizeShowcaseArtists,
  sanitizeShowcasePlaylists,
  sanitizeSongSnapshot,
  sanitizeUsageDevices,
} from './validation';

export { UserPresenceDO, JamRoomDO };

const SESSION_TTL_SECS = 60 * 60 * 24 * 30;
const DO_COOLDOWN_BASE_MS = 15_000;
const DO_COOLDOWN_MAX_MS = 45_000;
const HTTP_ONLINE_WINDOW_MS = 180_000;
const HTTP_JOIN_REQUEST_TTL_MS = 75_000;
const HTTP_JOIN_COOLDOWN_MS = 12_000;
const JAM_ROOM_TTL_MS = 2 * 3600_000;
const JAM_MEMBER_STALE_MS = 45_000;
const JAM_EVENT_RETENTION_MS = 3 * 3600_000;
let ephemeralDevSecret: string | null = null;
let doCooldownUntil = 0;
let doConsecutiveFailures = 0;

function markDoFailure(err: unknown) {
  if (isQuotaOrTransientDoError(err)) {
    doConsecutiveFailures = Math.min(4, doConsecutiveFailures + 1);
    const delay = Math.min(DO_COOLDOWN_MAX_MS, DO_COOLDOWN_BASE_MS * doConsecutiveFailures);
    doCooldownUntil = Date.now() + delay;
  }
}

function isDoInCooldown(now = Date.now()): boolean {
  if (now >= doCooldownUntil) {
    doConsecutiveFailures = 0;
    return false;
  }
  return true;
}

interface DbUserRow {
  sub: string;
  friend_code: string;
  email: string | null;
  display_name: string;
  picture: string;
  is_guest: number;
  share_listening: number;
  allow_join_requests: number;
  presence_json?: string;
  presence_updated_at?: number;
  last_seen_at?: number;
  created_at: number;
  updated_at: number;
}

function getJwtSecret(env: Env, url: URL): string {
  if (env.JWT_SECRET && env.JWT_SECRET.trim().length >= 16) {
    return env.JWT_SECRET.trim();
  }
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
    if (!ephemeralDevSecret) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      ephemeralDevSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return ephemeralDevSecret;
  }
  throw new Error('JWT_SECRET environment secret is not configured');
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('https://') || s.startsWith('http://')) return s;
  return '';
}

interface PublicJamSnapshot {
  ok: boolean;
  active: boolean;
  roomCode: string;
  hostName: string;
  hostPicture: string;
  memberCount: number;
  isPlaying: boolean;
  song: {
    id: string;
    title: string;
    artist: string;
    album: string;
    thumb: string;
    duration: string;
  } | null;
  updatedAt: number;
  expiresAt: number;
}

async function getPublicJamSnapshot(env: Env, rawCode: string): Promise<PublicJamSnapshot> {
  const code = sanitizeJamCode(rawCode);
  const empty: PublicJamSnapshot = {
    ok: true,
    active: false,
    roomCode: code || '',
    hostName: '',
    hostPicture: '',
    memberCount: 0,
    isPlaying: false,
    song: null,
    updatedAt: 0,
    expiresAt: 0,
  };
  if (!code) return empty;

  const now = Date.now();
  const room = await env.DB.prepare(
    'SELECT room_code, host_sub, state_json, updated_at, expires_at FROM jam_rooms WHERE room_code = ? AND expires_at > ?'
  )
    .bind(code, now)
    .first<{
      room_code: string;
      host_sub: string;
      state_json: string;
      updated_at: number;
      expires_at: number;
    }>();
  if (!room) return empty;

  const [hostRow, membersCountRow] = await Promise.all([
    env.DB.prepare('SELECT display_name, picture FROM users WHERE sub = ?')
      .bind(room.host_sub)
      .first<{ display_name: string; picture: string }>(),
    env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM jam_room_members WHERE room_code = ? AND last_seen_at >= ?'
    )
      .bind(code, now - JAM_MEMBER_STALE_MS)
      .first<{ cnt: number }>(),
  ]);

  let parsedState: {
    song?: Record<string, unknown> | null;
    isPlaying?: boolean;
  } | null = null;
  try {
    parsedState = JSON.parse(room.state_json || '{}');
  } catch {
    parsedState = null;
  }

  const rawSong = parsedState?.song;
  const song =
    rawSong && typeof rawSong === 'object' && typeof rawSong.title === 'string'
      ? {
          id: clampText(rawSong.id, 64),
          title: clampText(rawSong.title, 180),
          artist: clampText(rawSong.artist, 140),
          album: clampText(rawSong.album, 140),
          thumb: safeHttpUrl(rawSong.thumb),
          duration: clampText(rawSong.duration, 24),
        }
      : null;

  return {
    ok: true,
    active: true,
    roomCode: room.room_code,
    hostName: clampText(hostRow?.display_name, 80) || 'Vibes Listener',
    hostPicture: safeHttpUrl(hostRow?.picture),
    memberCount: Math.max(1, Number(membersCountRow?.cnt || 1)),
    isPlaying: Boolean(parsedState?.isPlaying),
    song,
    updatedAt: Number(room.updated_at || now),
    expiresAt: Number(room.expires_at || now),
  };
}

function renderJamPreviewHtml(snap: PublicJamSnapshot): string {
  const code = escapeHtml(snap.roomCode || 'JAM');
  const title = snap.active && snap.song
    ? `${snap.song.title} · Live Jam on Vibes`
    : snap.active
      ? `${snap.hostName}'s Jam Room (${snap.roomCode}) · Vibes`
      : 'Jam Room Ended · Vibes';
  const desc = snap.active && snap.song
    ? `${snap.hostName} is listening to ${snap.song.title}${snap.song.artist ? ' by ' + snap.song.artist : ''} with ${snap.memberCount} ${snap.memberCount === 1 ? 'listener' : 'listeners'}.`
    : snap.active
      ? `Join ${snap.hostName}'s live listening room on Vibes.`
      : 'This Jam room is no longer live. Start your own synced room on Vibes.';
  const ogImg = safeHttpUrl(snap.song?.thumb || snap.hostPicture);
  const deepLink = `vibes://jam/${encodeURIComponent(snap.roomCode || '')}`;
  const downloadUrl = 'https://github.com/UnityNimit/Vibes/releases/latest';

  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(desc);
  const safeOgImg = ogImg ? `<meta property="og:image" content="${escapeHtml(ogImg)}" />` : '';
  const safeArtMarkup = snap.song?.thumb
    ? `<img id="art" src="${escapeHtml(snap.song.thumb)}" alt="" />`
    : `<div id="artFallback" class="art-fallback">V</div>`;
  const initialSongTitle = escapeHtml(snap.song?.title || (snap.active ? 'Waiting for next track…' : 'Room Ended'));
  const initialSongArtist = escapeHtml(
    snap.song?.artist || (snap.active ? `Hosted by ${snap.hostName}` : 'Start a new Jam inside Vibes')
  );
  const initialStatus = snap.active
    ? `${snap.memberCount} listening · Live`
    : 'Offline';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>${safeTitle}</title>
<meta name="description" content="${safeDesc}" />
<meta property="og:title" content="${safeTitle}" />
<meta property="og:description" content="${safeDesc}" />
<meta property="og:type" content="music.song" />
${safeOgImg}
<meta name="twitter:card" content="summary_large_image" />
<meta name="theme-color" content="#050507" />
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;background:#050507;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;overflow:hidden;position:relative}
  .bg-blur{position:fixed;inset:-25%;background-position:center;background-size:cover;filter:blur(72px) saturate(1.5) brightness(.32);opacity:.7;z-index:0;transition:background-image .4s ease}
  .bg-glow{position:fixed;inset:0;background:radial-gradient(circle at 25% 15%,rgba(168,85,247,.32),transparent 52%),radial-gradient(circle at 80% 85%,rgba(59,130,246,.18),transparent 52%),linear-gradient(to bottom,rgba(5,5,7,.25),rgba(5,5,7,.92));z-index:1}
  .card{position:relative;z-index:2;width:100%;max-width:410px;border-radius:36px;background:rgba(16,16,22,.72);backdrop-filter:blur(28px);-webkit-backdrop-filter:blur(28px);padding:26px;display:flex;flex-direction:column;gap:20px;box-shadow:0 36px 100px rgba(0,0,0,.78)}
  .top{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .badge{display:inline-flex;align-items:center;gap:8px;padding:7px 13px;border-radius:999px;background:rgba(255,255,255,.08);font-size:12px;font-weight:600;color:#e5e7eb}
  .dot{width:8px;height:8px;border-radius:999px;background:${snap.active ? '#34d399' : '#6b7280'}}
  .code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;font-weight:700;letter-spacing:.18em;color:rgba(255,255,255,.72)}
  .art-wrap{width:100%;aspect-ratio:1/1;border-radius:28px;overflow:hidden;background:#111118;display:flex;align-items:center;justify-content:center;box-shadow:0 20px 60px rgba(0,0,0,.55)}
  .art-wrap img{width:100%;height:100%;object-fit:cover;display:block}
  .art-fallback{font-size:88px;font-weight:900;background:linear-gradient(135deg,#a855f7,#3b82f6);-webkit-background-clip:text;color:transparent}
  .meta{display:flex;flex-direction:column;gap:6px}
  .meta h1{font-size:24px;line-height:1.15;font-weight:800;letter-spacing:-.02em}
  .meta p{font-size:14px;color:rgba(255,255,255,.65)}
  .host{font-size:12px;color:rgba(255,255,255,.45)}
  .actions{display:flex;flex-direction:column;gap:10px}
  .btn{width:100%;height:50px;border-radius:16px;text-decoration:none;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;transition:transform .15s ease,opacity .15s ease}
  .btn:active{transform:scale(.98)}
  .btn-primary{background:#fff;color:#050507}
  .btn-secondary{background:rgba(255,255,255,.09);color:#fff}
  .brand{text-align:center;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:rgba(255,255,255,.38);letter-spacing:.14em;margin-top:2px}
</style>
</head>
<body>
  <div id="bgBlur" class="bg-blur"${ogImg ? ` style="background-image:url('${escapeHtml(ogImg)}')"` : ''}></div>
  <div class="bg-glow"></div>
  <main class="card">
    <div class="top">
      <div class="badge"><span id="liveDot" class="dot"></span><span id="statusText">${escapeHtml(initialStatus)}</span></div>
      <div class="code">${code}</div>
    </div>
    <div id="artWrap" class="art-wrap">${safeArtMarkup}</div>
    <div class="meta">
      <h1 id="songTitle">${initialSongTitle}</h1>
      <p id="songArtist">${initialSongArtist}</p>
      <span id="hostLine" class="host">${snap.active ? `Hosted by ${escapeHtml(snap.hostName)}` : 'Vibes · Live Synced Listening'}</span>
    </div>
    <div class="actions">
      ${snap.active ? `<a class="btn btn-primary" href="${deepLink}">Join in Vibes</a>` : ''}
      <a class="btn ${snap.active ? 'btn-secondary' : 'btn-primary'}" href="${downloadUrl}">Get Vibes App</a>
    </div>
    <div class="brand">VIBES · AD-FREE · SYNCED JAMS</div>
  </main>
  <script>
    (function(){
      var code = ${JSON.stringify(snap.roomCode || '')};
      if (!code) return;
      async function refresh(){
        try {
          var r = await fetch('/v1/jam/public/' + encodeURIComponent(code));
          if (!r.ok) return;
          var d = await r.json();
          var dot = document.getElementById('liveDot');
          var st = document.getElementById('statusText');
          var title = document.getElementById('songTitle');
          var artist = document.getElementById('songArtist');
          var host = document.getElementById('hostLine');
          var wrap = document.getElementById('artWrap');
          var bg = document.getElementById('bgBlur');
          if (!d.active) {
            if (dot) dot.style.background = '#6b7280';
            if (st) st.textContent = 'Offline';
            if (title) title.textContent = 'Room Ended';
            if (artist) artist.textContent = 'Start a new Jam inside Vibes';
            return;
          }
          if (dot) dot.style.background = '#34d399';
          if (st) st.textContent = (d.memberCount || 1) + ' listening · Live';
          if (host) host.textContent = 'Hosted by ' + (d.hostName || 'Vibes Listener');
          if (d.song && d.song.title) {
            if (title) title.textContent = d.song.title;
            if (artist) artist.textContent = d.song.artist || '';
            if (d.song.thumb && /^https?:\/\//i.test(d.song.thumb) && wrap) {
              var safeSrc = String(d.song.thumb);
              var cur = wrap.querySelector('img');
              if (!cur || cur.src !== safeSrc) {
                wrap.textContent = '';
                var im = document.createElement('img');
                im.src = safeSrc;
                im.alt = '';
                wrap.appendChild(im);
              }
              if (bg) bg.style.backgroundImage = 'url("' + safeSrc.replace(/["'()\\\r\n]/g,'') + '")';
            }
          }
        } catch (e) {}
      }
      setInterval(refresh, 6000);
    })();
  </script>
</body>
</html>`;
}

function toUserProfile(row: DbUserRow): UserProfile {
  return {
    sub: row.sub,
    friendCode: row.friend_code,
    displayName: row.display_name,
    picture: row.picture,
    isGuest: row.is_guest === 1,
    shareListening: row.share_listening === 1,
    allowJoinRequests: row.allow_join_requests === 1,
  };
}

function allowedGoogleClientIds(env: Env): string[] {
  return (env.ALLOWED_GOOGLE_CLIENT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function authenticateRequest(request: Request, env: Env, url: URL): Promise<SessionClaims | null> {
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = url.searchParams.get('token')?.trim() || '';
  const token = bearer || queryToken;
  if (!token) return null;
  return verifySessionJwt(token, getJwtSecret(env, url));
}

async function allocateUniqueFriendCode(db: D1Database): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const candidate = generateRandomFriendCode();
    const existing = await db
      .prepare('SELECT sub FROM users WHERE friend_code = ?')
      .bind(candidate)
      .first();
    if (!existing) return candidate;
  }
  throw new Error('Could not allocate unique friend code');
}

async function upsertUser(
  db: D1Database,
  params: {
    sub: string;
    email: string | null;
    displayName: string;
    picture: string;
    isGuest: boolean;
  }
): Promise<UserProfile> {
  const now = Date.now();
  const existing = await db
    .prepare('SELECT * FROM users WHERE sub = ?')
    .bind(params.sub)
    .first<DbUserRow>();

  if (existing) {
    await db
      .prepare(
        'UPDATE users SET email = COALESCE(?, email), display_name = ?, picture = ?, is_guest = ?, updated_at = ? WHERE sub = ?'
      )
      .bind(
        params.email,
        params.displayName,
        params.picture,
        params.isGuest ? 1 : 0,
        now,
        params.sub
      )
      .run();

    return toUserProfile({
      ...existing,
      email: params.email ?? existing.email,
      display_name: params.displayName,
      picture: params.picture,
      is_guest: params.isGuest ? 1 : 0,
      updated_at: now,
    });
  }

  const friendCode = await allocateUniqueFriendCode(db);
  await db
    .prepare(
      'INSERT INTO users (sub, friend_code, email, display_name, picture, is_guest, share_listening, allow_join_requests, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)'
    )
    .bind(
      params.sub,
      friendCode,
      params.email,
      params.displayName,
      params.picture,
      params.isGuest ? 1 : 0,
      now,
      now
    )
    .run();

  return {
    sub: params.sub,
    friendCode,
    displayName: params.displayName,
    picture: params.picture,
    isGuest: params.isGuest,
    shareListening: true,
    allowJoinRequests: true,
  };
}

async function issueSessionForUser(profile: UserProfile, secret: string) {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims: SessionClaims = {
    sub: profile.sub,
    name: profile.displayName,
    picture: profile.picture,
    isGuest: profile.isGuest,
    friendCode: profile.friendCode,
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SECS,
  };
  const token = await signSessionJwt(claims, secret);
  return { token, user: profile };
}

async function getFriendSubs(db: D1Database, sub: string): Promise<string[]> {
  const rows = await db
    .prepare('SELECT friend_sub FROM friendships WHERE user_sub = ? LIMIT ?')
    .bind(sub, MAX_FRIENDS)
    .all<{ friend_sub: string }>();
  return rows.results.map((r) => r.friend_sub);
}

async function notifyUserDO(env: Env, targetSub: string, event: unknown) {
  if (isDoInCooldown()) return;
  try {
    const stub = env.USER_PRESENCE.getByName(targetSub);
    await stub.fetch('https://do.internal/internal/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibes-sub': targetSub },
      body: JSON.stringify(event),
    });
  } catch (err) {
    markDoFailure(err);
  }
}

function parseD1Presence(row: DbUserRow, now: number): FriendWithPresence['presence'] {
  const lastSeen = Number(row.last_seen_at || 0);
  const presUpdated = Number(row.presence_updated_at || 0);
  const updatedAt = Math.max(lastSeen, presUpdated);
  const isOnline = updatedAt > 0 && now - updatedAt <= HTTP_ONLINE_WINDOW_MS;
  const isGhost = isOnline && row.share_listening === 0;

  if (!isOnline || row.share_listening === 0) {
    return {
      ...emptyPublicPresence(updatedAt, isGhost),
      online: isOnline,
    };
  }

  let song = null;
  let isPlaying = false;
  let jamCode: string | null = null;

  if (row.presence_json && now - presUpdated <= HTTP_ONLINE_WINDOW_MS) {
    try {
      const parsed = JSON.parse(row.presence_json) as {
        song?: unknown;
        isPlaying?: unknown;
        jamCode?: unknown;
      };
      song = sanitizeSongSnapshot(parsed.song);
      isPlaying = Boolean(parsed.isPlaying);
      jamCode = sanitizeJamCode(parsed.jamCode);
    } catch {
      // ignore malformed fallback json
    }
  }

  return {
    online: isOnline,
    ghostMode: false,
    song,
    isPlaying,
    jamCode,
    updatedAt,
  };
}

async function persistD1Presence(
  db: D1Database,
  sub: string,
  body: Record<string, unknown>,
  now: number
): Promise<FriendWithPresence['presence']> {
  const hasShare = typeof body.shareListening === 'boolean';
  const share = hasShare ? (body.shareListening as boolean) : true;
  const song = 'song' in body ? sanitizeSongSnapshot(body.song) : null;
  const isPlaying = share && typeof body.isPlaying === 'boolean' ? body.isPlaying : false;
  const jamCode = share && 'jamCode' in body ? sanitizeJamCode(body.jamCode) : null;
  const json = JSON.stringify({
    song: share ? song : null,
    isPlaying,
    jamCode,
  });

  if (hasShare) {
    await db
      .prepare(
        'UPDATE users SET share_listening = ?, presence_json = ?, presence_updated_at = ?, last_seen_at = ? WHERE sub = ?'
      )
      .bind(share ? 1 : 0, json, now, now, sub)
      .run();
  } else {
    await db
      .prepare(
        'UPDATE users SET presence_json = ?, presence_updated_at = ?, last_seen_at = ? WHERE sub = ?'
      )
      .bind(json, now, now, sub)
      .run();
  }

  return {
    online: true,
    ghostMode: !share,
    song: share ? song : null,
    isPlaying,
    jamCode,
    updatedAt: now,
  };
}

async function fetchFriendPresenceBatch(
  env: Env,
  friends: DbUserRow[]
): Promise<FriendWithPresence[]> {
  const now = Date.now();
  const skipDo = isDoInCooldown(now);

  const results = await Promise.all(
    friends.map(async (f): Promise<FriendWithPresence> => {
      const d1Fallback = parseD1Presence(f, now);
      let presence: FriendWithPresence['presence'] = d1Fallback;

      if (!skipDo) {
        try {
          const stub = env.USER_PRESENCE.getByName(f.sub);
          const resp = await stub.fetch('https://do.internal/internal/presence', {
            headers: { 'x-vibes-sub': f.sub },
          });
          if (resp.ok) {
            const doPresence = (await resp.json()) as FriendWithPresence['presence'];
            if (doPresence.online || doPresence.updatedAt >= d1Fallback.updatedAt) {
              presence = doPresence;
            }
          }
        } catch (err) {
          markDoFailure(err);
        }
      }

      if (f.share_listening === 0) {
        presence = {
          online: presence.online,
          ghostMode: Boolean(presence.online),
          song: null,
          isPlaying: false,
          jamCode: null,
          updatedAt: presence.updatedAt,
        };
      } else {
        presence = {
          ...presence,
          ghostMode: Boolean(presence.online && presence.ghostMode),
        };
      }

      return {
        sub: f.sub,
        friendCode: f.friend_code,
        displayName: f.display_name,
        picture: f.picture,
        isGuest: f.is_guest === 1,
        presence,
      } satisfies FriendWithPresence;
    })
  );

  return results;
}

const GITHUB_RELEASES_API = 'https://api.github.com/repos/unitynimit/Vibes/releases?per_page=100';
const DOWNLOAD_SYNC_COOLDOWN_MS = 120_000;
let downloadSchemaInitialized = false;
let showcaseSchemaInitialized = false;

async function ensureShowcaseSchema(db: D1Database): Promise<void> {
  if (showcaseSchemaInitialized) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS user_profile_showcase (
        sub TEXT PRIMARY KEY,
        share_profile INTEGER NOT NULL DEFAULT 1,
        pinned_artists_json TEXT NOT NULL DEFAULT '[]',
        playlists_json TEXT NOT NULL DEFAULT '[]',
        saved_albums_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    )
    .run();
  showcaseSchemaInitialized = true;
}

async function ensureDownloadSchema(db: D1Database): Promise<void> {
  if (downloadSchemaInitialized) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS download_asset_hwm (
      asset_key TEXT PRIMARY KEY,
      release_tag TEXT NOT NULL DEFAULT '',
      asset_name TEXT NOT NULL DEFAULT '',
      max_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS download_counter_state (
      id INTEGER PRIMARY KEY,
      confirmed_github_total INTEGER NOT NULL DEFAULT 0,
      pending_hits INTEGER NOT NULL DEFAULT 0,
      last_sync_at INTEGER NOT NULL DEFAULT 0,
      github_etag TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    )`),
  ]);
  downloadSchemaInitialized = true;
}

interface DownloadStats {
  total: number;
  githubTotal: number;
  pendingHits: number;
  updatedAt: number;
}

async function broadcastDownloadStats(env: Env, stats: DownloadStats): Promise<void> {
  try {
    const stub = env.USER_PRESENCE.getByName('__global:downloads__');
    await stub.fetch('https://do.internal/internal/downloads/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stats),
    });
  } catch (err) {
    markDoFailure(err);
  }
}

async function getAndMaybeSyncDownloadStats(env: Env, forceSync = false): Promise<DownloadStats> {
  await ensureDownloadSchema(env.DB);
  const now = Date.now();
  const row = await env.DB.prepare(
    'SELECT confirmed_github_total, pending_hits, last_sync_at, github_etag, updated_at FROM download_counter_state WHERE id = 1'
  ).first<{
    confirmed_github_total: number;
    pending_hits: number;
    last_sync_at: number;
    github_etag: string;
    updated_at: number;
  }>();

  let githubTotal = row?.confirmed_github_total ?? 0;
  let pendingHits = row?.pending_hits ?? 0;
  let updatedAt = row?.updated_at ?? now;
  const lastSyncAt = row?.last_sync_at ?? 0;
  const minCooldown = forceSync ? 15_000 : DOWNLOAD_SYNC_COOLDOWN_MS;

  if (now - lastSyncAt >= minCooldown) {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Vibes-Download-Counter/1.0',
      };
      if (row?.github_etag) {
        headers['If-None-Match'] = row.github_etag;
      }
      const ghResp = await fetch(GITHUB_RELEASES_API, { headers });
      if (ghResp.status === 304) {
        await env.DB.prepare(
          `INSERT INTO download_counter_state (id, confirmed_github_total, pending_hits, last_sync_at, github_etag, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET last_sync_at = excluded.last_sync_at`
        )
          .bind(githubTotal, pendingHits, now, row?.github_etag ?? '', updatedAt)
          .run();
      } else if (ghResp.ok) {
        const nextEtag = ghResp.headers.get('etag') || '';
        const releases = (await ghResp.json()) as Array<{
          tag_name?: string;
          assets?: Array<{ id?: number; name?: string; download_count?: number }>;
        }>;
        const upserts: D1PreparedStatement[] = [];
        for (const rel of Array.isArray(releases) ? releases : []) {
          const tag = clampText(rel?.tag_name || '', 64);
          for (const asset of Array.isArray(rel?.assets) ? rel.assets : []) {
            if (typeof asset?.id !== 'number') continue;
            const dl = Math.max(0, Math.floor(Number(asset.download_count) || 0));
            const assetKey = `gh:${asset.id}`;
            upserts.push(
              env.DB.prepare(
                `INSERT INTO download_asset_hwm (asset_key, release_tag, asset_name, max_count, updated_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(asset_key) DO UPDATE SET
                   release_tag = excluded.release_tag,
                   asset_name = excluded.asset_name,
                   max_count = MAX(download_asset_hwm.max_count, excluded.max_count),
                   updated_at = excluded.updated_at`
              ).bind(assetKey, tag, clampText(asset.name || '', 128), dl, now)
            );
          }
        }
        if (upserts.length > 0) {
          await env.DB.batch(upserts);
        }
        const sumRow = await env.DB.prepare(
          'SELECT COALESCE(SUM(max_count), 0) AS sum_total FROM download_asset_hwm'
        ).first<{ sum_total: number }>();
        const prevTotal = githubTotal + pendingHits;
        const reconciled = reconcileDownloadTotals(
          githubTotal,
          pendingHits,
          sumRow?.sum_total ?? 0
        );
        githubTotal = reconciled.githubTotal;
        pendingHits = reconciled.pendingHits;
        if (reconciled.total > prevTotal) {
          updatedAt = now;
        }
        await env.DB.prepare(
          `INSERT INTO download_counter_state (id, confirmed_github_total, pending_hits, last_sync_at, github_etag, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             confirmed_github_total = excluded.confirmed_github_total,
             pending_hits = excluded.pending_hits,
             last_sync_at = excluded.last_sync_at,
             github_etag = excluded.github_etag,
             updated_at = excluded.updated_at`
        )
          .bind(githubTotal, pendingHits, now, nextEtag, updatedAt)
          .run();

        if (reconciled.total > prevTotal) {
          await broadcastDownloadStats(env, {
            total: reconciled.total,
            githubTotal,
            pendingHits,
            updatedAt,
          });
        }
      }
    } catch {
      // Keep persistent D1 count cleanly on transient upstream errors
    }
  }

  return {
    total: githubTotal + pendingHits,
    githubTotal,
    pendingHits,
    updatedAt,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/health') {
        return jsonOk({ ok: true, service: 'vibes-social' });
      }

      // 0. Public Realtime Download Counter (edge-cached to absorb viral traffic spikes)
      if (path === '/v1/downloads' && request.method === 'GET') {
        const forceSync = url.searchParams.get('sync') === '1';
        const stats = await getAndMaybeSyncDownloadStats(env, forceSync);
        return new Response(JSON.stringify(stats), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json',
            'Cache-Control': forceSync ? 'no-store' : 'public, max-age=30, s-maxage=60',
          },
        });
      }

      if (path === '/v1/downloads/hit' && request.method === 'POST') {
        await ensureDownloadSchema(env.DB);
        const now = Date.now();
        await env.DB.prepare(
          `INSERT INTO download_counter_state (id, confirmed_github_total, pending_hits, last_sync_at, github_etag, updated_at)
           VALUES (1, 0, 1, 0, '', ?)
           ON CONFLICT(id) DO UPDATE SET
             pending_hits = download_counter_state.pending_hits + 1,
             updated_at = excluded.updated_at`
        )
          .bind(now)
          .run();

        const stats = await getAndMaybeSyncDownloadStats(env, false);
        await broadcastDownloadStats(env, stats);
        return jsonOk(stats);
      }

      if (path === '/v1/downloads/live') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return jsonError('Expected WebSocket upgrade', 426);
        }
        const stats = await getAndMaybeSyncDownloadStats(env, false);
        const stub = env.USER_PRESENCE.getByName('__global:downloads__');
        const wsUrl = new URL(request.url);
        wsUrl.pathname = '/internal/downloads/ws';
        wsUrl.searchParams.set('total', String(stats.total));
        wsUrl.searchParams.set('updatedAt', String(stats.updatedAt));
        return await stub.fetch(new Request(wsUrl.toString(), { headers: request.headers }));
      }

      // 1c. Public Zero-Install Jam Web Preview & JSON Snapshot
      if (path.startsWith('/v1/jam/public/') && request.method === 'GET') {
        const rawCode = decodeURIComponent(path.slice('/v1/jam/public/'.length));
        const snap = await getPublicJamSnapshot(env, rawCode);
        return new Response(JSON.stringify(snap), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=5, s-maxage=5',
          },
        });
      }

      if ((path.startsWith('/jam/') || path.startsWith('/j/')) && request.method === 'GET') {
        const prefix = path.startsWith('/jam/') ? '/jam/' : '/j/';
        const rawCode = decodeURIComponent(path.slice(prefix.length).split('/')[0] || '');
        const snap = await getPublicJamSnapshot(env, rawCode);
        return new Response(renderJamPreviewHtml(snap), {
          status: snap.active ? 200 : 404,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      // 1b. Desktop PKCE OAuth Token Proxy (injects GOOGLE_DESKTOP_CLIENT_SECRET server-side)
      if (path === '/v1/auth/google/desktop-token' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const built = buildDesktopTokenExchangeParams(
          body,
          allowedGoogleClientIds(env),
          env.GOOGLE_DESKTOP_CLIENT_SECRET || '',
          env.GOOGLE_DESKTOP_CLIENT_ID
        );
        if (!built.params) {
          const status = built.error?.includes('not configured') ? 503 : 400;
          return jsonError(built.error || 'Invalid desktop token request', status);
        }
        const upstream = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(built.params).toString(),
        });
        const upstreamText = await upstream.text();
        return new Response(upstreamText, {
          status: upstream.status,
          headers: {
            'Content-Type': 'application/json',
            ...CORS_HEADERS,
          },
        });
      }

      // 1. Google Authentication -> Edge Session JWT
      if (path === '/v1/auth/google' && request.method === 'POST') {
        const body = (await request.json()) as { idToken?: string; accessToken?: string };
        const clientIds = allowedGoogleClientIds(env);
        let identity = body.idToken
          ? await verifyGoogleIdToken(body.idToken, clientIds)
          : null;
        if (!identity && body.accessToken) {
          identity = await verifyGoogleAccessToken(body.accessToken, clientIds);
        }
        if (!identity) {
          return jsonError('Invalid Google credentials', 401);
        }

        const profile = await upsertUser(env.DB, {
          sub: `g:${identity.sub}`,
          email: identity.email || null,
          displayName: clampText(identity.name, 64) || 'Vibes Listener',
          picture: identity.picture,
          isGuest: false,
        });

        return jsonOk(await issueSessionForUser(profile, getJwtSecret(env, url)));
      }

      // 2. Guest Authentication -> Persistent Guest User Identity
      if (path === '/v1/auth/guest' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { guestId?: string };
        const rawGuestId = typeof body.guestId === 'string' ? body.guestId.trim() : '';
        const cleanUuid = /^[a-zA-Z0-9_-]{12,64}$/.test(rawGuestId)
          ? rawGuestId
          : crypto.randomUUID().replace(/-/g, '');
        const sub = `guest:${cleanUuid}`;

        const profile = await upsertUser(env.DB, {
          sub,
          email: null,
          displayName: 'Guest User',
          picture: '',
          isGuest: true,
        });

        return jsonOk(await issueSessionForUser(profile, getJwtSecret(env, url)));
      }

      // Authenticated routes below
      const claims = await authenticateRequest(request, env, url);
      if (!claims) {
        return jsonError('Unauthorized', 401);
      }

      // 3. WebSocket Hub (Presence + Join Requests)
      if (path === '/v1/ws') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return jsonError('Expected WebSocket upgrade', 426);
        }
        if (isDoInCooldown()) {
          return jsonError('Realtime WebSocket temporarily unavailable', 503);
        }
        try {
          const friendSubs = await getFriendSubs(env.DB, claims.sub);
          const stub = env.USER_PRESENCE.getByName(claims.sub);
          const forwardedHeaders = new Headers(request.headers);
          forwardedHeaders.set('x-vibes-sub', claims.sub);
          forwardedHeaders.set('x-vibes-friends', JSON.stringify(friendSubs));
          return await stub.fetch(new Request(request.url, { headers: forwardedHeaders }));
        } catch (err) {
          markDoFailure(err);
          return jsonError('Realtime WebSocket temporarily unavailable', 503);
        }
      }

      // 4. Scalable Edge Jam Signaling Room WebSocket
      if (path.startsWith('/v1/jam/signal/')) {
        const code = sanitizeJamCode(path.slice('/v1/jam/signal/'.length));
        if (!code) return jsonError('Invalid room code', 400);
        try {
          const stub = env.JAM_ROOM.getByName(code);
          const forwardedHeaders = new Headers(request.headers);
          forwardedHeaders.set('x-vibes-sub', claims.sub);
          return await stub.fetch(new Request(request.url, { headers: forwardedHeaders }));
        } catch (err) {
          markDoFailure(err);
          return jsonError('Signaling temporarily unavailable', 503);
        }
      }

      // 5. Profile & Privacy Settings
      if (path === '/v1/me' && request.method === 'GET') {
        await ensureShowcaseSchema(env.DB);
        const [row, showcaseRow] = await Promise.all([
          env.DB.prepare('SELECT * FROM users WHERE sub = ?').bind(claims.sub).first<DbUserRow>(),
          env.DB.prepare('SELECT share_profile FROM user_profile_showcase WHERE sub = ?')
            .bind(claims.sub)
            .first<{ share_profile: number }>(),
        ]);
        if (!row) return jsonError('User not found', 404);
        return jsonOk({
          user: {
            ...toUserProfile(row),
            shareProfile: showcaseRow ? showcaseRow.share_profile === 1 : true,
          },
        });
      }

      if (path === '/v1/me/privacy' && request.method === 'PATCH') {
        await ensureShowcaseSchema(env.DB);
        const body = (await request.json()) as {
          shareListening?: boolean;
          allowJoinRequests?: boolean;
          shareProfile?: boolean;
        };
        const [row, showcaseRow] = await Promise.all([
          env.DB.prepare('SELECT * FROM users WHERE sub = ?').bind(claims.sub).first<DbUserRow>(),
          env.DB.prepare('SELECT share_profile FROM user_profile_showcase WHERE sub = ?')
            .bind(claims.sub)
            .first<{ share_profile: number }>(),
        ]);
        if (!row) return jsonError('User not found', 404);

        const share =
          typeof body.shareListening === 'boolean'
            ? body.shareListening
            : row.share_listening === 1;
        const allowJoin =
          typeof body.allowJoinRequests === 'boolean'
            ? body.allowJoinRequests
            : row.allow_join_requests === 1;
        const shareProfile =
          typeof body.shareProfile === 'boolean'
            ? body.shareProfile
            : showcaseRow
              ? showcaseRow.share_profile === 1
              : true;
        const now = Date.now();

        const writes: D1PreparedStatement[] = [
          env.DB.prepare(
            'UPDATE users SET share_listening = ?, allow_join_requests = ?, updated_at = ? WHERE sub = ?'
          ).bind(share ? 1 : 0, allowJoin ? 1 : 0, now, claims.sub),
        ];

        if (typeof body.shareProfile === 'boolean') {
          writes.push(
            env.DB.prepare(
              `INSERT INTO user_profile_showcase (sub, share_profile, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(sub) DO UPDATE SET
                 share_profile = excluded.share_profile,
                 updated_at = excluded.updated_at`
            ).bind(claims.sub, shareProfile ? 1 : 0, now)
          );
        }

        await env.DB.batch(writes);

        if (!isDoInCooldown()) {
          try {
            const stub = env.USER_PRESENCE.getByName(claims.sub);
            await stub.fetch('https://do.internal/internal/presence', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-vibes-sub': claims.sub },
              body: JSON.stringify({ shareListening: share }),
            });
          } catch (err) {
            markDoFailure(err);
          }
        }

        return jsonOk({
          user: {
            ...toUserProfile(row),
            shareListening: share,
            allowJoinRequests: allowJoin,
            shareProfile,
          },
        });
      }

      if (path === '/v1/me/showcase' && request.method === 'PUT') {
        await ensureShowcaseSchema(env.DB);
        const body = (await request.json().catch(() => ({}))) as {
          pinnedArtists?: unknown;
          playlists?: unknown;
          savedAlbums?: unknown;
          shareProfile?: unknown;
        };

        const pinnedArtists = sanitizeShowcaseArtists(body.pinnedArtists);
        const playlists = sanitizeShowcasePlaylists(body.playlists);
        const savedAlbums = sanitizeShowcaseAlbums(body.savedAlbums);

        const existing = await env.DB.prepare(
          'SELECT share_profile FROM user_profile_showcase WHERE sub = ?'
        )
          .bind(claims.sub)
          .first<{ share_profile: number }>();

        const shareProfile =
          typeof body.shareProfile === 'boolean'
            ? body.shareProfile
            : existing
              ? existing.share_profile === 1
              : true;
        const now = Date.now();

        await env.DB.prepare(
          `INSERT INTO user_profile_showcase (
             sub, share_profile, pinned_artists_json, playlists_json, saved_albums_json, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(sub) DO UPDATE SET
             share_profile = excluded.share_profile,
             pinned_artists_json = excluded.pinned_artists_json,
             playlists_json = excluded.playlists_json,
             saved_albums_json = excluded.saved_albums_json,
             updated_at = excluded.updated_at`
        )
          .bind(
            claims.sub,
            shareProfile ? 1 : 0,
            JSON.stringify(pinnedArtists),
            JSON.stringify(playlists),
            JSON.stringify(savedAlbums),
            now
          )
          .run();

        return jsonOk({
          ok: true,
          shareProfile,
          counts: {
            pinnedArtists: pinnedArtists.length,
            playlists: playlists.length,
            savedAlbums: savedAlbums.length,
          },
          updatedAt: now,
        });
      }

      // 6. Friends List + Live Presence Snapshot + Incoming Requests + Fallback Join Events
      if (path === '/v1/friends' && request.method === 'GET') {
        const now = Date.now();
        const friendRows = await env.DB.prepare(
          `SELECT u.* FROM friendships f
           JOIN users u ON u.sub = f.friend_sub
           WHERE f.user_sub = ?
           ORDER BY f.created_at DESC
           LIMIT ?`
        )
          .bind(claims.sub, MAX_FRIENDS)
          .all<DbUserRow>();

        const reqRows = await env.DB.prepare(
          `SELECT fr.id, fr.from_sub, fr.created_at, u.friend_code, u.display_name, u.picture, u.is_guest
           FROM friend_requests fr
           JOIN users u ON u.sub = fr.from_sub
           WHERE fr.to_sub = ? AND fr.status = 'pending'
           ORDER BY fr.created_at DESC
           LIMIT 50`
        )
          .bind(claims.sub)
          .all<{
            id: string;
            from_sub: string;
            created_at: number;
            friend_code: string;
            display_name: string;
            picture: string;
            is_guest: number;
          }>();

        const fetchDoJoinInbox = async (): Promise<{
          pendingJoins: PendingJoinRequest[];
          joinEvents: Array<
            Extract<WsServerEvent, { type: 'JOIN_ACCEPTED' | 'JOIN_DECLINED' }>
          >;
        }> => {
          if (isDoInCooldown(now)) {
            return { pendingJoins: [], joinEvents: [] };
          }
          try {
            const stub = env.USER_PRESENCE.getByName(claims.sub);
            const resp = await stub.fetch('https://do.internal/internal/join-inbox', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-vibes-sub': claims.sub },
            });
            if (!resp.ok) return { pendingJoins: [], joinEvents: [] };
            return (await resp.json()) as {
              pendingJoins: PendingJoinRequest[];
              joinEvents: Array<Extract<WsServerEvent, { type: 'JOIN_ACCEPTED' | 'JOIN_DECLINED' }>>;
            };
          } catch (err) {
            markDoFailure(err);
            return { pendingJoins: [], joinEvents: [] };
          }
        };

        const [friends, incomingJoinRows, resolvedJoinRows, doInbox] = await Promise.all([
          fetchFriendPresenceBatch(env, friendRows.results),
          env.DB.prepare(
            `SELECT request_id, from_sub, from_name, from_picture, from_friend_code, from_is_guest, room_code, song_title, created_at, expires_at
             FROM join_requests
             WHERE to_sub = ? AND status = 'pending' AND expires_at > ?
             ORDER BY created_at DESC
             LIMIT 20`
          )
            .bind(claims.sub, now)
            .all<{
              request_id: string;
              from_sub: string;
              from_name: string;
              from_picture: string;
              from_friend_code: string;
              from_is_guest: number;
              room_code: string | null;
              song_title: string;
              created_at: number;
              expires_at: number;
            }>(),
          env.DB.prepare(
            `SELECT jr.request_id, jr.to_sub, jr.status, jr.room_code, u.display_name, u.picture
             FROM join_requests jr
             JOIN users u ON u.sub = jr.to_sub
             WHERE jr.from_sub = ? AND jr.status IN ('accepted', 'declined') AND jr.expires_at > ?
             ORDER BY jr.created_at DESC
             LIMIT 10`
          )
            .bind(claims.sub, now)
            .all<{
              request_id: string;
              to_sub: string;
              status: string;
              room_code: string | null;
              display_name: string;
              picture: string;
            }>(),
          fetchDoJoinInbox(),
        ]);

        if (resolvedJoinRows.results.length > 0) {
          await env.DB.batch(
            resolvedJoinRows.results.map((r) =>
              env.DB.prepare('DELETE FROM join_requests WHERE request_id = ?').bind(r.request_id)
            )
          );
        }

        const incomingRequests: PendingFriendRequestItem[] = reqRows.results.map((r) => ({
          id: r.id,
          fromSub: r.from_sub,
          friendCode: r.friend_code,
          displayName: r.display_name,
          picture: r.picture,
          isGuest: r.is_guest === 1,
          createdAt: r.created_at,
        }));

        const d1JoinRequests: PendingJoinRequest[] = incomingJoinRows.results.map((j) => ({
          requestId: j.request_id,
          fromSub: j.from_sub,
          fromName: j.from_name,
          fromPicture: j.from_picture,
          fromFriendCode: j.from_friend_code,
          fromIsGuest: j.from_is_guest === 1,
          kind: j.room_code ? 'jam_invite' : 'join_request',
          roomCode: j.room_code,
          songTitle: j.song_title || '',
          createdAt: j.created_at,
          expiresAt: j.expires_at,
        }));

        const joinRequestMap = new Map<string, PendingJoinRequest>();
        for (const reqItem of [...doInbox.pendingJoins, ...d1JoinRequests]) {
          if (!joinRequestMap.has(reqItem.requestId)) {
            joinRequestMap.set(reqItem.requestId, reqItem);
          }
        }
        const pendingJoinRequests = Array.from(joinRequestMap.values()).sort(
          (a, b) => b.createdAt - a.createdAt
        );

        const d1JoinEvents = resolvedJoinRows.results.map((r) =>
          r.status === 'accepted' && r.room_code
            ? {
                type: 'JOIN_ACCEPTED' as const,
                fromSub: r.to_sub,
                fromName: r.display_name,
                fromPicture: r.picture,
                roomCode: r.room_code,
                requestId: r.request_id,
              }
            : {
                type: 'JOIN_DECLINED' as const,
                fromSub: r.to_sub,
                requestId: r.request_id,
              }
        );

        const joinEventMap = new Map<
          string,
          Extract<WsServerEvent, { type: 'JOIN_ACCEPTED' | 'JOIN_DECLINED' }>
        >();
        for (const ev of [...doInbox.joinEvents, ...d1JoinEvents]) {
          if (!joinEventMap.has(ev.requestId)) {
            joinEventMap.set(ev.requestId, ev);
          }
        }
        const joinEvents = Array.from(joinEventMap.values());

        return jsonOk({ friends, incomingRequests, pendingJoinRequests, joinEvents });
      }

      // 7. Send Friend Request (by 6-char Friend Code OR Email)
      if (path === '/v1/friends/request' && request.method === 'POST') {
        const body = (await request.json()) as { target?: string };
        const rawTarget = (body.target || '').trim();
        if (!rawTarget) return jsonError('Enter a friend code or email', 400);

        let targetRow: DbUserRow | null = null;
        const asCode = normalizeFriendCode(rawTarget);
        if (asCode) {
          targetRow = await env.DB.prepare('SELECT * FROM users WHERE friend_code = ?')
            .bind(asCode)
            .first<DbUserRow>();
        } else if (rawTarget.includes('@')) {
          targetRow = await env.DB.prepare('SELECT * FROM users WHERE email = ?')
            .bind(rawTarget.toLowerCase())
            .first<DbUserRow>();
        }

        if (!targetRow) {
          return jsonError('No Vibes user found with that code or email', 404);
        }
        if (targetRow.sub === claims.sub) {
          return jsonError('That is your own account', 400);
        }

        const alreadyFriend = await env.DB.prepare(
          'SELECT 1 FROM friendships WHERE user_sub = ? AND friend_sub = ?'
        )
          .bind(claims.sub, targetRow.sub)
          .first();
        if (alreadyFriend) {
          return jsonError('Already friends', 409);
        }

        const friendCount = await env.DB.prepare(
          'SELECT COUNT(*) as cnt FROM friendships WHERE user_sub = ?'
        )
          .bind(claims.sub)
          .first<{ cnt: number }>();
        if ((friendCount?.cnt || 0) >= MAX_FRIENDS) {
          return jsonError('Friend limit reached', 400);
        }

        const now = Date.now();
        // Mutual auto-accept if the target already sent us a pending request!
        const reverseReq = await env.DB.prepare(
          "SELECT id FROM friend_requests WHERE from_sub = ? AND to_sub = ? AND status = 'pending'"
        )
          .bind(targetRow.sub, claims.sub)
          .first<{ id: string }>();

        const meRow = await env.DB.prepare('SELECT * FROM users WHERE sub = ?')
          .bind(claims.sub)
          .first<DbUserRow>();
        if (!meRow) return jsonError('Account not found', 404);

        if (reverseReq) {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM friend_requests WHERE id = ?').bind(reverseReq.id),
            env.DB.prepare(
              'INSERT OR IGNORE INTO friendships (user_sub, friend_sub, created_at) VALUES (?, ?, ?)'
            ).bind(claims.sub, targetRow.sub, now),
            env.DB.prepare(
              'INSERT OR IGNORE INTO friendships (user_sub, friend_sub, created_at) VALUES (?, ?, ?)'
            ).bind(targetRow.sub, claims.sub, now),
          ]);
          await Promise.allSettled([
            notifyUserDO(env, targetRow.sub, {
              type: 'FRIEND_ACCEPTED',
              friend: toUserProfile(meRow),
            }),
            notifyUserDO(env, claims.sub, {
              type: 'FRIEND_ACCEPTED',
              friend: toUserProfile(targetRow),
            }),
          ]);
          return jsonOk({ status: 'accepted', friend: toUserProfile(targetRow) });
        }

        const pendingOutgoing = await env.DB.prepare(
          "SELECT COUNT(*) as cnt FROM friend_requests WHERE from_sub = ? AND status = 'pending'"
        )
          .bind(claims.sub)
          .first<{ cnt: number }>();
        if ((pendingOutgoing?.cnt || 0) >= MAX_OUTGOING_REQUESTS) {
          return jsonError('Too many pending outgoing requests', 429);
        }

        const reqId = crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO friend_requests (id, from_sub, to_sub, status, created_at)
           VALUES (?, ?, ?, 'pending', ?)
           ON CONFLICT(from_sub, to_sub) DO UPDATE SET status = 'pending', created_at = excluded.created_at`
        )
          .bind(reqId, claims.sub, targetRow.sub, now)
          .run();

        await notifyUserDO(env, targetRow.sub, {
          type: 'FRIEND_REQUEST',
          request: {
            id: reqId,
            fromSub: claims.sub,
            friendCode: meRow.friend_code,
            displayName: meRow.display_name,
            picture: meRow.picture,
            isGuest: meRow.is_guest === 1,
            createdAt: now,
          } satisfies PendingFriendRequestItem,
        });

        return jsonOk({ status: 'requested', targetName: targetRow.display_name });
      }

      // 8. Accept / Decline Friend Request
      if (path === '/v1/friends/respond' && request.method === 'POST') {
        const body = (await request.json()) as { requestId?: string; accept?: boolean };
        if (!body.requestId) return jsonError('Missing requestId', 400);

        const reqRow = await env.DB.prepare(
          "SELECT * FROM friend_requests WHERE id = ? AND to_sub = ? AND status = 'pending'"
        )
          .bind(body.requestId, claims.sub)
          .first<{ id: string; from_sub: string; to_sub: string }>();
        if (!reqRow) return jsonError('Friend request not found', 404);

        if (!body.accept) {
          await env.DB.prepare("UPDATE friend_requests SET status = 'declined' WHERE id = ?")
            .bind(reqRow.id)
            .run();
          return jsonOk({ status: 'declined' });
        }

        const now = Date.now();
        await env.DB.batch([
          env.DB.prepare('DELETE FROM friend_requests WHERE id = ?').bind(reqRow.id),
          env.DB.prepare(
            'INSERT OR IGNORE INTO friendships (user_sub, friend_sub, created_at) VALUES (?, ?, ?)'
          ).bind(claims.sub, reqRow.from_sub, now),
          env.DB.prepare(
            'INSERT OR IGNORE INTO friendships (user_sub, friend_sub, created_at) VALUES (?, ?, ?)'
          ).bind(reqRow.from_sub, claims.sub, now),
        ]);

        const [meRow, friendRow] = await Promise.all([
          env.DB.prepare('SELECT * FROM users WHERE sub = ?').bind(claims.sub).first<DbUserRow>(),
          env.DB.prepare('SELECT * FROM users WHERE sub = ?').bind(reqRow.from_sub).first<DbUserRow>(),
        ]);

        if (meRow && friendRow) {
          await Promise.allSettled([
            notifyUserDO(env, reqRow.from_sub, {
              type: 'FRIEND_ACCEPTED',
              friend: toUserProfile(meRow),
            }),
            notifyUserDO(env, claims.sub, {
              type: 'FRIEND_ACCEPTED',
              friend: toUserProfile(friendRow),
            }),
          ]);
        }

        return jsonOk({ status: 'accepted' });
      }

      // 8b. Friend Creator-Style Music Profile (mutual friends + privacy-gated)
      const friendProfileMatch = path.match(/^\/v1\/friends\/([^/]+)\/profile$/);
      if (friendProfileMatch && request.method === 'GET') {
        const targetSub = decodeURIComponent(friendProfileMatch[1]);
        if (!targetSub) return jsonError('Missing friend id', 400);

        if (targetSub !== claims.sub) {
          const friendship = await env.DB.prepare(
            'SELECT 1 FROM friendships WHERE user_sub = ? AND friend_sub = ?'
          )
            .bind(claims.sub, targetSub)
            .first();
          if (!friendship) {
            return jsonError('You must be friends to view this profile', 403);
          }
        }

        await ensureShowcaseSchema(env.DB);

        const [targetRow, showcaseRow, historyRow] = await Promise.all([
          env.DB.prepare('SELECT * FROM users WHERE sub = ?').bind(targetSub).first<DbUserRow>(),
          env.DB.prepare(
            'SELECT share_profile, pinned_artists_json, playlists_json, saved_albums_json, updated_at FROM user_profile_showcase WHERE sub = ?'
          )
            .bind(targetSub)
            .first<{
              share_profile: number;
              pinned_artists_json: string;
              playlists_json: string;
              saved_albums_json: string;
              updated_at: number;
            }>(),
          env.DB.prepare(
            'SELECT history_json, usage_json, play_counts_json, updated_at FROM user_history WHERE sub = ?'
          )
            .bind(targetSub)
            .first<{
              history_json: string;
              usage_json: string;
              play_counts_json: string;
              updated_at: number;
            }>(),
        ]);

        if (!targetRow) return jsonError('Friend not found', 404);

        const [friendWithPresence] = await fetchFriendPresenceBatch(env, [targetRow]);
        const shareProfile = showcaseRow ? showcaseRow.share_profile === 1 : true;
        const isGhost = Boolean(friendWithPresence.presence.ghostMode) || targetRow.share_listening === 0;

        if (!shareProfile) {
          const emptyResp: FriendProfileResponse = {
            friend: {
              ...toUserProfile(targetRow),
              shareProfile: false,
            },
            presence: friendWithPresence.presence,
            shareProfile: false,
            isGhost,
            stats: {
              totalSecondsAllTime: 0,
              totalSecondsWeek: 0,
              uniqueArtists: 0,
              totalPlays: 0,
              topArtists: [],
            },
            topSongs: [],
            recentlyPlayed: [],
            pinnedArtists: [],
            playlists: [],
            savedAlbums: [],
            updatedAt: showcaseRow?.updated_at || targetRow.updated_at || 0,
          };
          return jsonOk(emptyResp);
        }

        let rawHistory: unknown = [];
        let rawUsage: unknown = {};
        let rawCounts: unknown = {};
        if (historyRow) {
          try { rawHistory = JSON.parse(historyRow.history_json || '[]'); } catch {}
          try { rawUsage = JSON.parse(historyRow.usage_json || '{}'); } catch {}
          try { rawCounts = JSON.parse(historyRow.play_counts_json || '{}'); } catch {}
        }

        let rawPinnedArtists: unknown = [];
        let rawPlaylists: unknown = [];
        let rawAlbums: unknown = [];
        if (showcaseRow) {
          try { rawPinnedArtists = JSON.parse(showcaseRow.pinned_artists_json || '[]'); } catch {}
          try { rawPlaylists = JSON.parse(showcaseRow.playlists_json || '[]'); } catch {}
          try { rawAlbums = JSON.parse(showcaseRow.saved_albums_json || '[]'); } catch {}
        }

        const derived = buildFriendProfileDerivedData(
          sanitizeHistoryList(rawHistory),
          sanitizePlayCounts(rawCounts),
          sanitizeUsageDevices(rawUsage)
        );

        const resp: FriendProfileResponse = {
          friend: {
            ...toUserProfile(targetRow),
            shareProfile: true,
          },
          presence: friendWithPresence.presence,
          shareProfile: true,
          isGhost,
          stats: derived.stats,
          topSongs: derived.topSongs,
          // Avoid leaking live timestamps if the friend is currently in Ghost mode
          recentlyPlayed: isGhost ? [] : derived.recentlyPlayed,
          pinnedArtists: sanitizeShowcaseArtists(rawPinnedArtists),
          playlists: sanitizeShowcasePlaylists(rawPlaylists),
          savedAlbums: sanitizeShowcaseAlbums(rawAlbums),
          updatedAt: Math.max(showcaseRow?.updated_at || 0, historyRow?.updated_at || 0),
        };
        return jsonOk(resp);
      }

      // 9. Remove Friend
      if (path.startsWith('/v1/friends/') && request.method === 'DELETE') {
        const targetSub = decodeURIComponent(path.slice('/v1/friends/'.length));
        if (!targetSub) return jsonError('Missing friend id', 400);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM friendships WHERE user_sub = ? AND friend_sub = ?').bind(
            claims.sub,
            targetSub
          ),
          env.DB.prepare('DELETE FROM friendships WHERE user_sub = ? AND friend_sub = ?').bind(
            targetSub,
            claims.sub
          ),
        ]);
        await notifyUserDO(env, targetSub, { type: 'FRIEND_REMOVED', sub: claims.sub });
        return jsonOk({ removed: true });
      }

      // 10. HTTP Fallback Presence Update & Keepalive
      if (path === '/v1/presence' && request.method === 'PUT') {
        const now = Date.now();
        const rawText = await request.text();
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          return jsonError('Invalid JSON payload', 400);
        }

        if (!isDoInCooldown(now)) {
          try {
            const stub = env.USER_PRESENCE.getByName(claims.sub);
            const res = await stub.fetch('https://do.internal/internal/presence', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-vibes-sub': claims.sub },
              body: rawText,
            });
            if (res.ok) {
              return new Response(res.body, {
                status: res.status,
                headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
              });
            }
          } catch (err) {
            markDoFailure(err);
          }
        }

        const presence = await persistD1Presence(env.DB, claims.sub, body, now);
        return jsonOk({ ok: true, mode: 'http-fallback', presence });
      }

      if (path === '/v1/heartbeat' && request.method === 'POST') {
        const now = Date.now();
        await env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE sub = ?')
          .bind(now, claims.sub)
          .run();
        return jsonOk({ ok: true, ts: now });
      }

      // 11. 1-Tap Request to Join OR Invite a Friend into Your Jam Room
      if ((path === '/v1/jam/request' || path === '/v1/jam/invite') && request.method === 'POST') {
        const isInvite = path === '/v1/jam/invite';
        const body = (await request.json()) as {
          targetSub?: string;
          roomCode?: string;
          songTitle?: string;
        };
        const targetSub = (body.targetSub || '').trim();
        if (!targetSub) return jsonError('Missing targetSub', 400);
        const inviteRoomCode = isInvite ? sanitizeJamCode(body.roomCode) : null;
        if (isInvite && !inviteRoomCode) {
          return jsonError('Valid roomCode required for invite', 400);
        }

        const edge = await env.DB.prepare(
          'SELECT 1 FROM friendships WHERE user_sub = ? AND friend_sub = ?'
        )
          .bind(claims.sub, targetSub)
          .first();
        if (!edge) {
          return jsonError(
            isInvite ? 'You can only invite friends' : 'You can only request to join friends',
            403
          );
        }

        const targetRow = await env.DB.prepare('SELECT allow_join_requests FROM users WHERE sub = ?')
          .bind(targetSub)
          .first<{ allow_join_requests: number }>();
        if (targetRow && targetRow.allow_join_requests === 0) {
          return jsonError('This friend has invites disabled', 403);
        }

        const now = Date.now();
        if (!isDoInCooldown(now)) {
          try {
            const stub = env.USER_PRESENCE.getByName(targetSub);
            const res = await stub.fetch('https://do.internal/internal/join-request', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-vibes-sub': targetSub },
              body: JSON.stringify({
                fromSub: claims.sub,
                fromName: claims.name,
                fromPicture: claims.picture,
                fromFriendCode: claims.friendCode,
                fromIsGuest: claims.isGuest,
                kind: isInvite ? 'jam_invite' : 'join_request',
                roomCode: inviteRoomCode,
                songTitle: clampText(body.songTitle, 120),
              }),
            });
            const data = (await res.json()) as { ok?: boolean; requestId?: string; error?: string };
            if (!res.ok) return jsonError(data.error || 'Request failed', res.status);
            return jsonOk(data);
          } catch (err) {
            markDoFailure(err);
          }
        }

        const existingReq = await env.DB.prepare(
          'SELECT created_at FROM join_requests WHERE to_sub = ? AND from_sub = ?'
        )
          .bind(targetSub, claims.sub)
          .first<{ created_at: number }>();
        if (existingReq && now - existingReq.created_at < HTTP_JOIN_COOLDOWN_MS) {
          return jsonError('Please wait a moment before sending another request.', 429);
        }

        const requestId = crypto.randomUUID();
        const safeSongTitle = clampText(body.songTitle, 120);
        await env.DB.prepare(
          `INSERT INTO join_requests
            (request_id, to_sub, from_sub, from_name, from_picture, from_friend_code, from_is_guest, status, room_code, song_title, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
           ON CONFLICT(to_sub, from_sub) DO UPDATE SET
             request_id = excluded.request_id,
             from_name = excluded.from_name,
             from_picture = excluded.from_picture,
             from_friend_code = excluded.from_friend_code,
             from_is_guest = excluded.from_is_guest,
             status = 'pending',
             room_code = excluded.room_code,
             song_title = excluded.song_title,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at`
        )
          .bind(
            requestId,
            targetSub,
            claims.sub,
            clampText(claims.name, 80) || 'Vibes Listener',
            clampText(claims.picture, 512),
            clampText(claims.friendCode, 12),
            claims.isGuest ? 1 : 0,
            inviteRoomCode,
            safeSongTitle,
            now,
            now + HTTP_JOIN_REQUEST_TTL_MS
          )
          .run();
        return jsonOk({ ok: true, mode: 'http-fallback', requestId });
      }

      // 11b. Low-Latency D1 Inbox Wait (sub-400ms invite & response delivery even without Durable Objects)
      if (path === '/v1/inbox/wait' && request.method === 'GET') {
        const knownRaw = (url.searchParams.get('known') || '').trim();
        const knownIds = new Set(
          knownRaw
            ? knownRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30)
            : []
        );

        const maxChecks = 11;
        for (let step = 0; step < maxChecks; step++) {
          const checkNow = Date.now();
          const rows = await env.DB.prepare(
            `SELECT 'in' AS dir, request_id, from_sub AS other_sub, from_name AS other_name, from_picture AS other_picture, from_friend_code AS other_code, from_is_guest AS other_is_guest, status, room_code, song_title, created_at, expires_at
             FROM join_requests
             WHERE to_sub = ? AND status = 'pending' AND expires_at > ?
             UNION ALL
             SELECT 'out' AS dir, jr.request_id, jr.to_sub AS other_sub, u.display_name AS other_name, u.picture AS other_picture, u.friend_code AS other_code, u.is_guest AS other_is_guest, jr.status, jr.room_code, '' AS song_title, jr.created_at, jr.expires_at
             FROM join_requests jr
             JOIN users u ON u.sub = jr.to_sub
             WHERE jr.from_sub = ? AND jr.status IN ('accepted', 'declined') AND jr.expires_at > ?
             LIMIT 25`
          )
            .bind(claims.sub, checkNow, claims.sub, checkNow)
            .all<{
              dir: string;
              request_id: string;
              other_sub: string;
              other_name: string;
              other_picture: string;
              other_code: string;
              other_is_guest: number;
              status: string;
              room_code: string | null;
              song_title: string;
              created_at: number;
              expires_at: number;
            }>();

          const pendingJoinRequests: PendingJoinRequest[] = [];
          const joinEvents: Array<Extract<WsServerEvent, { type: 'JOIN_ACCEPTED' | 'JOIN_DECLINED' }>> = [];
          const outIdsToDelete: string[] = [];
          let hasNewSignal = false;

          for (const r of rows.results) {
            if (r.dir === 'in') {
              pendingJoinRequests.push({
                requestId: r.request_id,
                fromSub: r.other_sub,
                fromName: r.other_name,
                fromPicture: r.other_picture,
                fromFriendCode: r.other_code,
                fromIsGuest: r.other_is_guest === 1,
                kind: r.room_code ? 'jam_invite' : 'join_request',
                roomCode: r.room_code,
                songTitle: r.song_title || '',
                createdAt: r.created_at,
                expiresAt: r.expires_at,
              });
              if (!knownIds.has(r.request_id)) {
                hasNewSignal = true;
              }
            } else {
              hasNewSignal = true;
              outIdsToDelete.push(r.request_id);
              if (r.status === 'accepted' && r.room_code) {
                joinEvents.push({
                  type: 'JOIN_ACCEPTED',
                  fromSub: r.other_sub,
                  fromName: r.other_name,
                  fromPicture: r.other_picture,
                  roomCode: r.room_code,
                  requestId: r.request_id,
                });
              } else {
                joinEvents.push({
                  type: 'JOIN_DECLINED',
                  fromSub: r.other_sub,
                  requestId: r.request_id,
                });
              }
            }
          }

          if (outIdsToDelete.length > 0) {
            await env.DB.batch(
              outIdsToDelete.map((id) =>
                env.DB.prepare('DELETE FROM join_requests WHERE request_id = ?').bind(id)
              )
            );
          }

          // Detect if previously-held incoming requests disappeared/expired on the server
          const activeInSet = new Set(pendingJoinRequests.map((p) => p.requestId));
          const hadExpired = Array.from(knownIds).some((id) => !activeInSet.has(id));

          if (hasNewSignal || hadExpired) {
            return jsonOk({ pendingJoinRequests, joinEvents, ts: checkNow });
          }

          if (step < maxChecks - 1) {
            await new Promise((resolve) => setTimeout(resolve, 350));
          }
        }

        return jsonOk({ pendingJoinRequests: null, joinEvents: [], ts: Date.now() });
      }

      // 11c. Edge D1 Jam Rooms & Fast Sync Relay (NAT-proof & Durable-Object-quota-independent)
      if (path === '/v1/jam/rooms' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          roomCode?: string;
          state?: unknown;
          member?: { name?: string; picture?: string; isGuest?: boolean; device?: string };
        };
        const code = sanitizeJamCode(body.roomCode);
        if (!code) return jsonError('Valid roomCode required', 400);

        const now = Date.now();
        const expiresAt = now + JAM_ROOM_TTL_MS;
        const stateJson = JSON.stringify(body.state ?? {});
        const memName = clampText(body.member?.name, 80) || claims.name || 'Vibes Listener';
        const memPic = clampText(body.member?.picture, 512) || claims.picture || '';
        const memGuest = body.member?.isGuest ?? claims.isGuest ? 1 : 0;
        const memDev = clampText(body.member?.device, 20) || 'other';

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO jam_rooms (room_code, host_sub, state_json, members_version, updated_at, expires_at)
             VALUES (?, ?, ?, 1, ?, ?)
             ON CONFLICT(room_code) DO UPDATE SET
               host_sub = excluded.host_sub,
               state_json = excluded.state_json,
               members_version = jam_rooms.members_version + 1,
               updated_at = excluded.updated_at,
               expires_at = excluded.expires_at`
          ).bind(code, claims.sub, stateJson, now, expiresAt),
          env.DB.prepare(
            `INSERT INTO jam_room_members (room_code, sub, name, picture, is_guest, device, role, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, 'host', ?)
             ON CONFLICT(room_code, sub) DO UPDATE SET
               name = excluded.name,
               picture = excluded.picture,
               is_guest = excluded.is_guest,
               device = excluded.device,
               role = 'host',
               last_seen_at = excluded.last_seen_at`
          ).bind(code, claims.sub, memName, memPic, memGuest, memDev, now),
          env.DB.prepare('DELETE FROM jam_room_members WHERE room_code = ? AND last_seen_at < ?').bind(
            code,
            now - JAM_MEMBER_STALE_MS
          ),
        ]);

        const [roomRow, membersRes, maxEvt] = await Promise.all([
          env.DB.prepare('SELECT members_version FROM jam_rooms WHERE room_code = ?').bind(code).first<{
            members_version: number;
          }>(),
          env.DB.prepare(
            'SELECT sub, name, picture, is_guest, device, role FROM jam_room_members WHERE room_code = ? AND last_seen_at >= ? ORDER BY role DESC, last_seen_at ASC LIMIT 40'
          )
            .bind(code, now - JAM_MEMBER_STALE_MS)
            .all<{
              sub: string;
              name: string;
              picture: string;
              is_guest: number;
              device: string;
              role: string;
            }>(),
          env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM jam_room_events WHERE room_code = ?')
            .bind(code)
            .first<{ max_id: number }>(),
        ]);

        const members = membersRes.results.map((m) => ({
          peerId: m.sub,
          name: m.name,
          picture: m.picture,
          isGuest: m.is_guest === 1,
          device: m.device,
          isHost: m.role === 'host',
        }));

        return jsonOk({
          ok: true,
          roomCode: code,
          hostSub: claims.sub,
          members,
          membersVersion: roomRow?.members_version ?? 1,
          lastEventId: maxEvt?.max_id ?? 0,
          stateUpdatedAt: now,
        });
      }

      if (path.startsWith('/v1/jam/rooms/')) {
        const subPath = path.slice('/v1/jam/rooms/'.length);
        const slashIdx = subPath.indexOf('/');
        const rawCode = slashIdx === -1 ? subPath : subPath.slice(0, slashIdx);
        const action = slashIdx === -1 ? '' : subPath.slice(slashIdx + 1);
        const code = sanitizeJamCode(decodeURIComponent(rawCode));
        if (!code) return jsonError('Invalid room code', 400);

        if (action === 'join' && request.method === 'POST') {
          const now = Date.now();
          const room = await env.DB.prepare(
            'SELECT room_code, host_sub, state_json, members_version, updated_at, expires_at FROM jam_rooms WHERE room_code = ? AND expires_at > ?'
          )
            .bind(code, now)
            .first<{
              room_code: string;
              host_sub: string;
              state_json: string;
              members_version: number;
              updated_at: number;
              expires_at: number;
            }>();
          if (!room) {
            return jsonError('Room not found', 404);
          }

          const body = (await request.json().catch(() => ({}))) as {
            member?: { name?: string; picture?: string; isGuest?: boolean; device?: string };
          };
          const memName = clampText(body.member?.name, 80) || claims.name || 'Vibes Listener';
          const memPic = clampText(body.member?.picture, 512) || claims.picture || '';
          const memGuest = body.member?.isGuest ?? claims.isGuest ? 1 : 0;
          const memDev = clampText(body.member?.device, 20) || 'other';
          const role = room.host_sub === claims.sub ? 'host' : 'guest';

          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO jam_room_members (room_code, sub, name, picture, is_guest, device, role, last_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(room_code, sub) DO UPDATE SET
                 name = excluded.name,
                 picture = excluded.picture,
                 is_guest = excluded.is_guest,
                 device = excluded.device,
                 role = excluded.role,
                 last_seen_at = excluded.last_seen_at`
            ).bind(code, claims.sub, memName, memPic, memGuest, memDev, role, now),
            env.DB.prepare('DELETE FROM jam_room_members WHERE room_code = ? AND last_seen_at < ?').bind(
              code,
              now - JAM_MEMBER_STALE_MS
            ),
            env.DB.prepare('UPDATE jam_rooms SET members_version = members_version + 1 WHERE room_code = ?').bind(
              code
            ),
          ]);

          const [membersRes, maxEvt] = await Promise.all([
            env.DB.prepare(
              'SELECT sub, name, picture, is_guest, device, role FROM jam_room_members WHERE room_code = ? AND last_seen_at >= ? ORDER BY role DESC, last_seen_at ASC LIMIT 40'
            )
              .bind(code, now - JAM_MEMBER_STALE_MS)
              .all<{
                sub: string;
                name: string;
                picture: string;
                is_guest: number;
                device: string;
                role: string;
              }>(),
            env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM jam_room_events WHERE room_code = ?')
              .bind(code)
              .first<{ max_id: number }>(),
          ]);

          let parsedState: unknown = null;
          try {
            parsedState = JSON.parse(room.state_json);
          } catch {
            parsedState = null;
          }

          return jsonOk({
            ok: true,
            roomCode: code,
            hostSub: room.host_sub,
            state: parsedState,
            stateUpdatedAt: room.updated_at,
            membersVersion: room.members_version + 1,
            lastEventId: maxEvt?.max_id ?? 0,
            members: membersRes.results.map((m) => ({
              peerId: m.sub,
              name: m.name,
              picture: m.picture,
              isGuest: m.is_guest === 1,
              device: m.device,
              isHost: m.role === 'host',
            })),
          });
        }

        if (action === 'msg' && request.method === 'POST') {
          const now = Date.now();
          const body = (await request.json().catch(() => ({}))) as {
            msg?: Record<string, unknown>;
            state?: unknown;
            toSub?: string;
            keepalive?: boolean;
          };

          const room = await env.DB.prepare(
            'SELECT host_sub FROM jam_rooms WHERE room_code = ? AND expires_at > ?'
          )
            .bind(code, now)
            .first<{ host_sub: string }>();
          if (!room) return jsonError('Room ended', 404);

          const stmts: D1PreparedStatement[] = [
            env.DB.prepare(
              'UPDATE jam_room_members SET last_seen_at = ? WHERE room_code = ? AND sub = ?'
            ).bind(now, code, claims.sub),
          ];

          if (body.keepalive && room.host_sub === claims.sub) {
            const pruned = await env.DB.prepare(
              'DELETE FROM jam_room_members WHERE room_code = ? AND last_seen_at < ?'
            )
              .bind(code, now - JAM_MEMBER_STALE_MS)
              .run();
            if ((pruned.meta?.changes ?? 0) > 0) {
              stmts.push(
                env.DB.prepare(
                  'UPDATE jam_rooms SET members_version = members_version + 1 WHERE room_code = ?'
                ).bind(code)
              );
            }
          }

          if (body.state !== undefined && room.host_sub === claims.sub) {
            stmts.push(
              env.DB.prepare(
                'UPDATE jam_rooms SET state_json = ?, updated_at = ?, expires_at = ? WHERE room_code = ?'
              ).bind(JSON.stringify(body.state), now, now + JAM_ROOM_TTL_MS, code)
            );
          }

          if (body.msg && typeof body.msg === 'object') {
            const payloadStr = JSON.stringify({ ...body.msg, fromSub: claims.sub });
            const targetSub = typeof body.toSub === 'string' && body.toSub.trim() ? body.toSub.trim() : null;
            stmts.push(
              env.DB.prepare(
                'INSERT INTO jam_room_events (room_code, from_sub, to_sub, payload_json, created_at) VALUES (?, ?, ?, ?, ?)'
              ).bind(code, claims.sub, targetSub, payloadStr, now)
            );
            if (Math.random() < 0.15) {
              stmts.push(
                env.DB.prepare('DELETE FROM jam_room_events WHERE room_code = ? AND created_at < ?').bind(
                  code,
                  now - 90_000
                )
              );
            }
          }

          await env.DB.batch(stmts);
          return jsonOk({ ok: true, stateUpdatedAt: now });
        }

        if (action === 'wait' && request.method === 'GET') {
          const afterId = Math.max(0, Number(url.searchParams.get('after') || '0') || 0);
          const stateTs = Math.max(0, Number(url.searchParams.get('stateTs') || '0') || 0);
          const clientMv = Math.max(0, Number(url.searchParams.get('mv') || '0') || 0);
          const clientRole = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
          const maxChecks = 10;

          for (let step = 0; step < maxChecks; step++) {
            const checkNow = Date.now();
            const [room, evRows] = await Promise.all([
              env.DB.prepare(
                'SELECT host_sub, state_json, members_version, updated_at, expires_at FROM jam_rooms WHERE room_code = ?'
              )
                .bind(code)
                .first<{
                  host_sub: string;
                  state_json: string;
                  members_version: number;
                  updated_at: number;
                  expires_at: number;
                }>(),
              env.DB.prepare(
                `SELECT id, from_sub, payload_json
                 FROM jam_room_events
                 WHERE room_code = ? AND id > ? AND (to_sub IS NULL OR to_sub = ?)
                 ORDER BY id ASC
                 LIMIT 25`
              )
                .bind(code, afterId, claims.sub)
                .all<{ id: number; from_sub: string; payload_json: string }>(),
            ]);

            if (!room || room.expires_at <= checkNow) {
              return jsonOk({ ended: true, events: [] });
            }

            const stateChanged = clientRole !== 'host' && room.updated_at > stateTs;
            const membersChanged = room.members_version !== clientMv;
            const filteredEvents = evRows.results.filter((e) => e.from_sub !== claims.sub);
            const highestEventId =
              evRows.results.length > 0 ? evRows.results[evRows.results.length - 1].id : afterId;

            if (
              filteredEvents.length > 0 ||
              stateChanged ||
              membersChanged ||
              step === maxChecks - 1
            ) {
              let members = undefined;
              if (membersChanged) {
                const memRes = await env.DB.prepare(
                  'SELECT sub, name, picture, is_guest, device, role FROM jam_room_members WHERE room_code = ? AND last_seen_at >= ? ORDER BY role DESC, last_seen_at ASC LIMIT 40'
                )
                  .bind(code, checkNow - JAM_MEMBER_STALE_MS)
                  .all<{
                    sub: string;
                    name: string;
                    picture: string;
                    is_guest: number;
                    device: string;
                    role: string;
                  }>();
                members = memRes.results.map((m) => ({
                  peerId: m.sub,
                  name: m.name,
                  picture: m.picture,
                  isGuest: m.is_guest === 1,
                  device: m.device,
                  isHost: m.role === 'host',
                }));
              }

              let parsedState: unknown = undefined;
              if (stateChanged) {
                try {
                  parsedState = JSON.parse(room.state_json);
                } catch {
                  parsedState = undefined;
                }
              }

              const events = filteredEvents
                .map((e) => {
                  try {
                    return JSON.parse(e.payload_json) as Record<string, unknown>;
                  } catch {
                    return null;
                  }
                })
                .filter((x): x is Record<string, unknown> => x !== null);

              return jsonOk({
                ended: false,
                events,
                lastEventId: highestEventId,
                state: parsedState,
                stateUpdatedAt: room.updated_at,
                membersVersion: room.members_version,
                members,
              });
            }

            await new Promise((resolve) => setTimeout(resolve, 320));
          }
          return jsonOk({ ended: false, events: [] });
        }

        if (action === 'leave' && request.method === 'POST') {
          const room = await env.DB.prepare('SELECT host_sub FROM jam_rooms WHERE room_code = ?')
            .bind(code)
            .first<{ host_sub: string }>();
          if (!room) return jsonOk({ ok: true });
          if (room.host_sub === claims.sub) {
            await env.DB.batch([
              env.DB.prepare('DELETE FROM jam_rooms WHERE room_code = ?').bind(code),
              env.DB.prepare('DELETE FROM jam_room_members WHERE room_code = ?').bind(code),
              env.DB.prepare('DELETE FROM jam_room_events WHERE room_code = ?').bind(code),
            ]);
          } else {
            await env.DB.batch([
              env.DB.prepare('DELETE FROM jam_room_members WHERE room_code = ? AND sub = ?').bind(
                code,
                claims.sub
              ),
              env.DB.prepare(
                'UPDATE jam_rooms SET members_version = members_version + 1 WHERE room_code = ?'
              ).bind(code),
            ]);
          }
          return jsonOk({ ok: true });
        }

        return jsonError('Not found', 404);
      }

      // 12. Respond to Join Request / Clear Invite (Accept auto-shares host Jam room code)
      if (path === '/v1/jam/respond' && request.method === 'POST') {
        const body = (await request.json()) as {
          requestId?: string;
          fromSub?: string;
          accept?: boolean;
          roomCode?: string;
          skipNotify?: boolean;
        };
        if (!body.requestId || !body.fromSub) {
          return jsonError('Missing requestId or fromSub', 400);
        }
        const accept = Boolean(body.accept);
        const roomCode = accept ? sanitizeJamCode(body.roomCode) : null;
        const skipNotify = Boolean(body.skipNotify);
        const now = Date.now();

        if (!isDoInCooldown(now)) {
          try {
            const stub = env.USER_PRESENCE.getByName(claims.sub);
            await stub.fetch('https://do.internal/internal/join-respond', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-vibes-sub': claims.sub },
              body: JSON.stringify({
                requestId: body.requestId,
                fromSub: body.fromSub,
                hostSub: claims.sub,
                hostName: claims.name,
                hostPicture: claims.picture,
                accept,
                roomCode,
                skipNotify,
              }),
            });
            return jsonOk({ ok: true });
          } catch (err) {
            markDoFailure(err);
          }
        }

        if (skipNotify) {
          await env.DB.prepare(
            'DELETE FROM join_requests WHERE to_sub = ? AND (request_id = ? OR from_sub = ?)'
          )
            .bind(claims.sub, body.requestId, body.fromSub)
            .run();
          return jsonOk({ ok: true, mode: 'http-fallback' });
        }

        await env.DB.prepare(
          `UPDATE join_requests
           SET status = ?, room_code = ?, expires_at = ?
           WHERE to_sub = ? AND from_sub = ?`
        )
          .bind(
            accept && roomCode ? 'accepted' : 'declined',
            roomCode,
            now + HTTP_JOIN_REQUEST_TTL_MS,
            claims.sub,
            body.fromSub
          )
          .run();
        return jsonOk({ ok: true, mode: 'http-fallback' });
      }

      // 13. ICE / Cloudflare Calls TURN Server Credentials (optional)
      if (path === '/v1/jam/ice' && request.method === 'GET') {
        const baseIce = [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:stun.l.google.com:19302' },
        ];
        if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
          try {
            const turnRes = await fetch(
              `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ ttl: 14400 }),
              }
            );
            if (turnRes.ok) {
              const turnData = (await turnRes.json()) as { iceServers?: unknown[] };
              if (Array.isArray(turnData.iceServers)) {
                return jsonOk({ iceServers: turnData.iceServers });
              }
            }
          } catch {
            // fallback cleanly to STUN
          }
        }
        return jsonOk({ iceServers: baseIce });
      }

      // 14. Account Play History & Multi-Device Usage Time Sync
      if (path === '/v1/history' && request.method === 'GET') {
        const row = await env.DB.prepare(
          'SELECT history_json, usage_json, play_counts_json, updated_at FROM user_history WHERE sub = ?'
        )
          .bind(claims.sub)
          .first<{
            history_json: string;
            usage_json: string;
            play_counts_json: string;
            updated_at: number;
          }>();

        if (!row) {
          return jsonOk({
            history: [],
            dailyUsageDevices: {},
            playCounts: {},
            updatedAt: 0,
          });
        }

        let parsedHistory: unknown = [];
        let parsedUsage: unknown = {};
        let parsedCounts: unknown = {};
        try { parsedHistory = JSON.parse(row.history_json || '[]'); } catch {}
        try { parsedUsage = JSON.parse(row.usage_json || '{}'); } catch {}
        try { parsedCounts = JSON.parse(row.play_counts_json || '{}'); } catch {}

        return jsonOk({
          history: sanitizeHistoryList(parsedHistory),
          dailyUsageDevices: sanitizeUsageDevices(parsedUsage),
          playCounts: sanitizePlayCounts(parsedCounts),
          updatedAt: row.updated_at || 0,
        });
      }

      if (path === '/v1/history/sync' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          history?: unknown;
          dailyUsageDevices?: unknown;
          playCounts?: unknown;
        };
        const incomingHistory = sanitizeHistoryList(body.history);
        const incomingUsage = sanitizeUsageDevices(body.dailyUsageDevices);
        const incomingCounts = sanitizePlayCounts(body.playCounts);

        const existing = await env.DB.prepare(
          'SELECT history_json, usage_json, play_counts_json, updated_at FROM user_history WHERE sub = ?'
        )
          .bind(claims.sub)
          .first<{
            history_json: string;
            usage_json: string;
            play_counts_json: string;
            updated_at: number;
          }>();

        let existingHistoryRaw: unknown = [];
        let existingUsageRaw: unknown = {};
        let existingCountsRaw: unknown = {};
        if (existing) {
          try { existingHistoryRaw = JSON.parse(existing.history_json || '[]'); } catch {}
          try { existingUsageRaw = JSON.parse(existing.usage_json || '{}'); } catch {}
          try { existingCountsRaw = JSON.parse(existing.play_counts_json || '{}'); } catch {}
        }

        const existingHistory = sanitizeHistoryList(existingHistoryRaw);
        const existingUsage = sanitizeUsageDevices(existingUsageRaw);
        const existingCounts = sanitizePlayCounts(existingCountsRaw);

        const mergedHistory = mergeHistoryLists(existingHistory, incomingHistory);
        const mergedUsage = mergeUsageDevices(existingUsage, incomingUsage);
        const mergedCounts = mergePlayCounts(existingCounts, incomingCounts);

        const prevHistStr = existing ? existing.history_json : '[]';
        const prevUsageStr = existing ? existing.usage_json : '{}';
        const prevCountsStr = existing ? existing.play_counts_json : '{}';
        const nextHistStr = JSON.stringify(mergedHistory);
        const nextUsageStr = JSON.stringify(mergedUsage);
        const nextCountsStr = JSON.stringify(mergedCounts);

        let updatedAt = existing?.updated_at ?? 0;
        if (
          !existing ||
          prevHistStr !== nextHistStr ||
          prevUsageStr !== nextUsageStr ||
          prevCountsStr !== nextCountsStr
        ) {
          updatedAt = Date.now();
          await env.DB.prepare(
            `INSERT INTO user_history (sub, history_json, usage_json, play_counts_json, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(sub) DO UPDATE SET
               history_json = excluded.history_json,
               usage_json = excluded.usage_json,
               play_counts_json = excluded.play_counts_json,
               updated_at = excluded.updated_at`
          )
            .bind(claims.sub, nextHistStr, nextUsageStr, nextCountsStr, updatedAt)
            .run();
        }

        return jsonOk({
          history: mergedHistory,
          dailyUsageDevices: mergedUsage,
          playCounts: mergedCounts,
          updatedAt,
        });
      }

      return jsonError('Not found', 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal server error';
      return jsonError(msg, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = Date.now();
    ctx.waitUntil(
      (async () => {
        const cleanups = [
          env.DB.prepare('DELETE FROM jam_rooms WHERE expires_at < ?').bind(now),
          env.DB.prepare('DELETE FROM jam_room_members WHERE last_seen_at < ?').bind(now - JAM_MEMBER_STALE_MS * 4),
          env.DB.prepare('DELETE FROM jam_room_events WHERE created_at < ?').bind(now - JAM_EVENT_RETENTION_MS),
          env.DB.prepare('DELETE FROM join_requests WHERE expires_at < ?').bind(now),
        ];
        for (const stmt of cleanups) {
          try {
            await stmt.run();
          } catch {
            // Table may not exist yet or transient error; continue remaining cleanups
          }
        }
      })()
    );
  },
};
