import type { SessionClaims } from './types';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const FRIEND_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

interface GoogleJwk extends JsonWebKey {
  kid?: string;
}

let jwksCache: { keys: GoogleJwk[]; fetchedAt: number } | null = null;

function b64UrlEncodeBytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64UrlEncodeJson(val: unknown): string {
  return b64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(val)));
}

function b64UrlDecodeBytes(str: string): Uint8Array {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const bin = atob(normalized + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function generateRandomFriendCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += FRIEND_CODE_ALPHABET[bytes[i] % FRIEND_CODE_ALPHABET.length];
  }
  return code;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function signSessionJwt(claims: SessionClaims, secret: string): Promise<string> {
  const header = b64UrlEncodeJson({ alg: 'HS256', typ: 'JWT' });
  const payload = b64UrlEncodeJson(claims);
  const input = `${header}.${payload}`;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return `${input}.${b64UrlEncodeBytes(new Uint8Array(sig))}`;
}

export async function verifySessionJwt(token: string, secret: string): Promise<SessionClaims | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const input = `${headerB64}.${payloadB64}`;
    const key = await hmacKey(secret);
    const sigBytes = b64UrlDecodeBytes(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(input));
    if (!valid) return null;
    const claims = JSON.parse(new TextDecoder().decode(b64UrlDecodeBytes(payloadB64))) as SessionClaims;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!claims.sub || !claims.exp || claims.exp < nowSec) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

async function getGoogleJwks(): Promise<GoogleJwk[]> {
  const now = Date.now();
  if (jwksCache && now - jwksCache.fetchedAt < 3600_000) {
    return jwksCache.keys;
  }
  const resp = await fetch(GOOGLE_JWKS_URL, {
    cf: { cacheTtl: 3600, cacheEverything: true },
  } as RequestInit);
  if (!resp.ok) {
    throw new Error(`Google JWKS fetch failed (${resp.status})`);
  }
  const data = (await resp.json()) as { keys?: GoogleJwk[] };
  const keys = data.keys ?? [];
  jwksCache = { keys, fetchedAt: now };
  return keys;
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  name: string;
  picture: string;
}

export async function verifyGoogleIdToken(
  idToken: string,
  allowedClientIds: string[]
): Promise<VerifiedGoogleIdentity | null> {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(b64UrlDecodeBytes(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(b64UrlDecodeBytes(parts[1]))) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
      iss?: string;
      aud?: string;
      azp?: string;
      exp?: number;
    };

    if (header.alg !== 'RS256' || !header.kid) return null;
    if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec - 60) return null;

    if (allowedClientIds.length > 0) {
      const audOk = Boolean(payload.aud && allowedClientIds.includes(payload.aud));
      const azpOk = Boolean(payload.azp && allowedClientIds.includes(payload.azp));
      if (!audOk && !azpOk) return null;
    }

    const keys = await getGoogleJwks();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;

    const publicKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigValid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      b64UrlDecodeBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!sigValid || !payload.sub) return null;

    const email = (payload.email || '').trim().toLowerCase();
    const name = (payload.name || email.split('@')[0] || 'Vibes Listener').trim();
    return {
      sub: payload.sub,
      email,
      name,
      picture: (payload.picture || '').trim(),
    };
  } catch {
    return null;
  }
}

export async function verifyGoogleAccessToken(
  accessToken: string,
  allowedClientIds: string[]
): Promise<VerifiedGoogleIdentity | null> {
  try {
    const infoResp = await fetch(
      `${GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!infoResp.ok) return null;
    const info = (await infoResp.json()) as {
      sub?: string;
      aud?: string;
      azp?: string;
      expires_in?: string;
      email?: string;
    };

    if (allowedClientIds.length > 0) {
      const audOk = Boolean(info.aud && allowedClientIds.includes(info.aud));
      const azpOk = Boolean(info.azp && allowedClientIds.includes(info.azp));
      if (!audOk && !azpOk) return null;
    }

    const profileResp = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!profileResp.ok) return null;
    const prof = (await profileResp.json()) as {
      sub?: string;
      email?: string;
      name?: string;
      picture?: string;
    };
    const sub = prof.sub || info.sub;
    if (!sub) return null;
    const email = (prof.email || info.email || '').trim().toLowerCase();
    return {
      sub,
      email,
      name: (prof.name || email.split('@')[0] || 'Vibes Listener').trim(),
      picture: (prof.picture || '').trim(),
    };
  } catch {
    return null;
  }
}
