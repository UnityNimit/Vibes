import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateRandomFriendCode,
  signSessionJwt,
  verifySessionJwt,
} from '../src/crypto.ts';
import {
  buildDesktopTokenExchangeParams,
  emptyPublicPresence,
  isQuotaOrTransientDoError,
  mergeHistoryLists,
  mergePlayCounts,
  mergeUsageDevices,
  normalizeFriendCode,
  sanitizeJamCode,
  sanitizeSongSnapshot,
} from '../src/validation.ts';

test('session JWT sign and verify roundtrip rejects tampering', async () => {
  const secret = 'test-secret-key-at-least-32-chars-long';
  const now = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    {
      sub: 'g:12345',
      name: 'Nimit',
      picture: 'https://example.com/a.jpg',
      isGuest: false,
      friendCode: 'AB7K9M',
      iat: now,
      exp: now + 3600,
    },
    secret
  );

  const verified = await verifySessionJwt(token, secret);
  assert.ok(verified);
  assert.equal(verified.sub, 'g:12345');
  assert.equal(verified.friendCode, 'AB7K9M');

  const wrongSecret = await verifySessionJwt(token, 'wrong-secret-key-at-least-32-chars-long');
  assert.equal(wrongSecret, null);

  const tampered = token.slice(0, -4) + 'AAAA';
  assert.equal(await verifySessionJwt(tampered, secret), null);
});

test('friend code generator and validators enforce clean invariants', () => {
  for (let i = 0; i < 30; i++) {
    const code = generateRandomFriendCode();
    assert.ok(normalizeFriendCode(code));
    assert.equal(normalizeFriendCode(`#${code.toLowerCase()}`), code);
  }
  assert.equal(normalizeFriendCode('O01IAB'), null);
  assert.equal(normalizeFriendCode('SHORT'), null);
  assert.equal(sanitizeJamCode('  ab12x '), 'AB12X');
  assert.equal(sanitizeJamCode('bad room!'), null);
});

test('song snapshot sanitization strips invalid thumbnails and clamps long fields', () => {
  const longTitle = 'A'.repeat(250);
  const clean = sanitizeSongSnapshot({
    id: 'vid123',
    title: longTitle,
    artist: 'Artist',
    thumb: 'javascript:alert(1)',
  });
  assert.ok(clean);
  assert.equal(clean.title.length, 160);
  assert.equal(clean.thumb, '');
  assert.equal(sanitizeSongSnapshot({ title: 'Missing ID' }), null);
});

test('fallback presence helpers detect DO quota errors cleanly', () => {
  const empty = emptyPublicPresence(12345);
  assert.equal(empty.online, false);
  assert.equal(empty.song, null);
  assert.equal(empty.updatedAt, 12345);

  assert.equal(
    isQuotaOrTransientDoError(new Error('Exceeded allowed volume of requests in Durable Objects free tier.')),
    true
  );
  assert.equal(isQuotaOrTransientDoError(new Error('Some unrelated validation failure')), false);
});

test('multi-device usage and history merge preserves both devices and caps cleanly', () => {
  const devAUsage = {
    '2026-12-04': { dev_a: 420 },
    '2026-12-05': { dev_a: 900, dev_b: 120 },
  };
  const devBUsage = {
    '2026-12-05': { dev_a: 600, dev_b: 310 },
    '2026-12-06': { dev_b: 180 },
  };
  const mergedUsage = mergeUsageDevices(devAUsage, devBUsage);
  assert.deepEqual(mergedUsage, {
    '2026-12-06': { dev_b: 180 },
    '2026-12-05': { dev_a: 900, dev_b: 310 },
    '2026-12-04': { dev_a: 420 },
  });

  const histA = [
    { song: { id: 's1', title: 'Track 1', artist: 'A' }, playedAt: 1000, playCount: 2 },
    { song: { id: 's2', title: 'Track 2', artist: 'B' }, playedAt: 3000, playCount: 1 },
  ];
  const histB = [
    { song: { id: 's1', title: 'Track 1', artist: 'A' }, playedAt: 5000, playCount: 4 },
    { song: { id: 's3', title: 'Track 3', artist: 'C' }, playedAt: 2000, playCount: 3 },
  ];
  const mergedHist = mergeHistoryLists(histA, histB);
  assert.equal(mergedHist.length, 3);
  assert.equal(mergedHist[0].song.id, 's1');
  assert.equal(mergedHist[0].playCount, 4);
  assert.equal(mergedHist[1].song.id, 's2');
  assert.equal(mergedHist[2].song.id, 's3');

  const mergedCounts = mergePlayCounts({ s1: 2, s2: 5 }, { s1: 4, s3: 1 });
  assert.deepEqual(mergedCounts, { s2: 5, s1: 4, s3: 1 });
});

test('desktop OAuth token proxy validates clientId, redirect URI, and grants', () => {
  const allowed = ['desktop-client-id'];
  const authBuilt = buildDesktopTokenExchangeParams(
    {
      grantType: 'authorization_code',
      clientId: 'desktop-client-id',
      code: 'auth-code-123',
      codeVerifier: 'verifier-xyz',
      redirectUri: 'http://127.0.0.1:41234/callback',
    },
    allowed,
    'secret-value'
  );
  assert.equal(authBuilt.error, undefined);
  assert.equal(authBuilt.params?.client_secret, 'secret-value');
  assert.equal(authBuilt.params?.grant_type, 'authorization_code');

  const badRedirect = buildDesktopTokenExchangeParams(
    {
      grantType: 'authorization_code',
      clientId: 'desktop-client-id',
      code: 'c',
      codeVerifier: 'v',
      redirectUri: 'https://evil.example.com/callback',
    },
    allowed,
    'secret-value'
  );
  assert.match(badRedirect.error || '', /Invalid desktop redirect URI/);

  const badClient = buildDesktopTokenExchangeParams(
    {
      grantType: 'refresh_token',
      clientId: 'other-client',
      refreshToken: 'rt-1',
    },
    allowed,
    'secret-value'
  );
  assert.match(badClient.error || '', /not allowed/);
});
