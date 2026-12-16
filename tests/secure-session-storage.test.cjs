const test = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');

const {
  SecureSessionStorage,
  splitChunks,
  sanitizeSecureKey,
  SECURE_CHUNK_CHARS,
} = require('../.test-build/services/secure-session-storage.js');

function fakeSecure(available = true) {
  const map = new Map();
  return {
    map,
    getItemAsync: async (k) => (map.has(k) ? map.get(k) : null),
    setItemAsync: async (k, v) => {
      // Emulate SecureStore's ~2048-byte refusal.
      if (Buffer.byteLength(v, 'utf8') > 2048) throw new Error('value too large');
      map.set(k, v);
    },
    deleteItemAsync: async (k) => { map.delete(k); },
    isAvailableAsync: async () => available,
  };
}

function fakeLegacy() {
  const map = new Map();
  return {
    map,
    getItem: async (k) => (map.has(k) ? map.get(k) : null),
    setItem: async (k, v) => { map.set(k, v); },
    removeItem: async (k) => { map.delete(k); },
  };
}

const KEY = 'sb-projectref-auth-token';

test('large session round-trips through chunked SecureStore, nothing in AsyncStorage', async () => {
  const secure = fakeSecure();
  const legacy = fakeLegacy();
  const storage = new SecureSessionStorage(secure, legacy);
  const session = JSON.stringify({ access_token: 'a'.repeat(1500), refresh_token: 'r'.repeat(800), user: { email: 'x@y.z' } });
  await storage.setItem(KEY, session);
  assert.equal(legacy.map.size, 0);
  assert.ok(secure.map.size > 2, 'value is chunked');
  for (const v of secure.map.values()) assert.ok(Buffer.byteLength(v, 'utf8') <= 2048);
  assert.equal(await storage.getItem(KEY), session);
});

test('legacy plaintext session migrates once and is deleted from AsyncStorage', async () => {
  const secure = fakeSecure();
  const legacy = fakeLegacy();
  legacy.map.set(KEY, '{"access_token":"old"}');
  const storage = new SecureSessionStorage(secure, legacy);
  assert.equal(await storage.getItem(KEY), '{"access_token":"old"}');
  assert.equal(legacy.map.has(KEY), false, 'plaintext copy deleted');
  assert.equal(await storage.getItem(KEY), '{"access_token":"old"}', 'second read from SecureStore');
});

test('overwrite with shorter value removes old generation chunks', async () => {
  const secure = fakeSecure();
  const storage = new SecureSessionStorage(secure, fakeLegacy());
  await storage.setItem(KEY, 'x'.repeat(3000));
  const before = secure.map.size;
  await storage.setItem(KEY, 'short');
  assert.ok(secure.map.size < before);
  assert.equal(await storage.getItem(KEY), 'short');
});

test('removeItem clears chunks, manifest and legacy copy', async () => {
  const secure = fakeSecure();
  const legacy = fakeLegacy();
  const storage = new SecureSessionStorage(secure, legacy);
  await storage.setItem(KEY, 'y'.repeat(1200));
  legacy.map.set(KEY, 'stale');
  await storage.removeItem(KEY);
  assert.equal(secure.map.size, 0);
  assert.equal(legacy.map.size, 0);
  assert.equal(await storage.getItem(KEY), null);
});

test('missing chunk (torn entry) returns null and cleans up', async () => {
  const secure = fakeSecure();
  const storage = new SecureSessionStorage(secure, fakeLegacy());
  await storage.setItem(KEY, 'z'.repeat(1500));
  const chunkKey = [...secure.map.keys()].find((k) => k.includes('.chunk.1'));
  secure.map.delete(chunkKey);
  assert.equal(await storage.getItem(KEY), null);
  assert.equal(secure.map.size, 0);
});

test('unavailable SecureStore falls back to legacy storage', async () => {
  const secure = fakeSecure(false);
  const legacy = fakeLegacy();
  const storage = new SecureSessionStorage(secure, legacy);
  await storage.setItem(KEY, 'fallback');
  assert.equal(legacy.map.get(KEY), 'fallback');
  assert.equal(await storage.getItem(KEY), 'fallback');
});

test('chunking respects byte limit and surrogate pairs; keys sanitized', () => {
  const value = '😀'.repeat(600) + 'ع'.repeat(600);
  const chunks = splitChunks(value);
  assert.equal(chunks.join(''), value);
  for (const c of chunks) {
    assert.ok(c.length <= SECURE_CHUNK_CHARS);
    assert.ok(Buffer.byteLength(c, 'utf8') <= 2048);
  }
  assert.equal(sanitizeSecureKey('@pharmacyaccounts/auth/local-user/v1'), '_pharmacyaccounts_auth_local-user_v1');
  assert.deepEqual(splitChunks(''), ['']);
});
