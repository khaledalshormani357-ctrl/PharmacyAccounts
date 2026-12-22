// Local account password hashing.
//
// New hashes: PBKDF2-HMAC-SHA256 with a per-password random salt,
// stored as `pbkdf2-sha256$<iterations>$<saltHex>$<derivedKeyHex>`.
// SHA-256/PBKDF2 are implemented here in plain TypeScript because the
// Expo/RN runtime exposes no synchronous KDF (expo-crypto only offers
// async digests, and authenticateUser is a synchronous API), and the
// unit-test build runs in Node without native modules. The salt comes
// from expo-crypto's CSPRNG on device (lazy require so Node tests do
// not load the native module), falling back to globalThis.crypto.
//
// Legacy hashes (`ph_<hex>`, the old unsalted djb2-style simpleHash)
// still verify so existing users are not locked out; callers must
// rehash on successful login when needsRehash() is true.

export const PBKDF2_ITERATIONS = 100000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const PREFIX = 'pbkdf2-sha256';

// ─── Byte helpers ───────────────────────────────────────────────────

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// ─── SHA-256 (FIPS 180-4) ───────────────────────────────────────────

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

type Sha256State = [number, number, number, number, number, number, number, number];

const SHA256_INITIAL: Sha256State = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

function sha256Compress(state: Sha256State, view: DataView, blockOffset: number): Sha256State {
  const w = new Uint32Array(64);
  for (let i = 0; i < 16; i++) w[i] = view.getUint32(blockOffset + i * 4);
  for (let i = 16; i < 64; i++) {
    const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
    const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, h] = state;
  for (let i = 0; i < 64; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + s1 + ch + K[i] + w[i]) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + maj) | 0;
    h = g; g = f; f = e; e = (d + temp1) | 0;
    d = c; c = b; b = a; a = (temp1 + temp2) | 0;
  }
  return [
    (state[0] + a) | 0, (state[1] + b) | 0, (state[2] + c) | 0, (state[3] + d) | 0,
    (state[4] + e) | 0, (state[5] + f) | 0, (state[6] + g) | 0, (state[7] + h) | 0,
  ];
}

/** SHA-256 of `message` continuing from a state that has already
 * absorbed `processedBytes` (a multiple of 64). Lets HMAC precompute
 * the pad blocks once per password instead of once per iteration. */
function sha256FromState(
  initialState: Sha256State,
  message: Uint8Array,
  processedBytes: number,
): Uint8Array {
  const totalLength = processedBytes + message.length;
  const paddedLength = (((message.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, (totalLength * 8) >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(totalLength / 0x20000000));
  let state = initialState;
  for (let block = 0; block < paddedLength; block += 64) {
    state = sha256Compress(state, view, block);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  state.forEach((value, i) => outView.setUint32(i * 4, value >>> 0));
  return out;
}

function sha256(message: Uint8Array): Uint8Array {
  return sha256FromState(SHA256_INITIAL, message, 0);
}

interface HmacKeyStates { inner: Sha256State; outer: Sha256State }

function hmacKeyStates(key: Uint8Array): HmacKeyStates {
  const blockKey = key.length > 64 ? sha256(key) : key;
  const innerPad = new Uint8Array(64);
  const outerPad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const byte = i < blockKey.length ? blockKey[i] : 0;
    innerPad[i] = byte ^ 0x36;
    outerPad[i] = byte ^ 0x5c;
  }
  return {
    inner: sha256Compress(SHA256_INITIAL, new DataView(innerPad.buffer), 0),
    outer: sha256Compress(SHA256_INITIAL, new DataView(outerPad.buffer), 0),
  };
}

function hmacSha256WithStates(states: HmacKeyStates, message: Uint8Array): Uint8Array {
  return sha256FromState(states.outer, sha256FromState(states.inner, message, 64), 64);
}

/** PBKDF2-HMAC-SHA256, 32-byte derived key, hex encoded. Exported for tests. */
export function pbkdf2Sha256Hex(password: string, saltHex: string, iterations: number): string {
  const salt = fromHex(saltHex);
  if (!salt || !Number.isInteger(iterations) || iterations < 1) return '';
  const passwordBytes = utf8Bytes(password);
  const firstMessage = new Uint8Array(salt.length + 4);
  firstMessage.set(salt);
  new DataView(firstMessage.buffer).setUint32(salt.length, 1);
  const keyStates = hmacKeyStates(passwordBytes);
  let u = hmacSha256WithStates(keyStates, firstMessage);
  const derived = Uint8Array.from(u);
  for (let i = 1; i < iterations; i++) {
    u = hmacSha256WithStates(keyStates, u);
    for (let j = 0; j < KEY_BYTES; j++) derived[j] ^= u[j];
  }
  return toHex(derived);
}

// ─── Salt ───────────────────────────────────────────────────────────

declare const require: ((id: string) => unknown) | undefined;

function randomSaltHex(): string {
  const bytes = new Uint8Array(SALT_BYTES);
  // On device: expo-crypto CSPRNG. Lazy require keeps the native module
  // out of the Node unit-test build; Metro bundles the literal require.
  try {
    if (typeof require === 'function') {
      const cryptoModule = require('expo-crypto') as {
        getRandomBytes?: (count: number) => Uint8Array;
      };
      const random = cryptoModule.getRandomBytes?.(SALT_BYTES);
      if (random && random.length === SALT_BYTES) return toHex(Uint8Array.from(random));
    }
  } catch {
    // Fall through to WebCrypto.
  }
  const webCrypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (webCrypto?.getRandomValues) {
    webCrypto.getRandomValues(bytes);
    return toHex(bytes);
  }
  // Last resort (no CSPRNG exposed): salt uniqueness still holds via
  // time + Math.random mixing; never reached on Expo/Node/web.
  for (let i = 0; i < SALT_BYTES; i++) {
    bytes[i] = Math.floor(Math.random() * 256) ^ ((Date.now() >> (i % 4) * 8) & 0xff);
  }
  return toHex(bytes);
}

// ─── Public API ─────────────────────────────────────────────────────

export function hashPassword(password: string): string {
  const saltHex = randomSaltHex();
  const derived = pbkdf2Sha256Hex(password, saltHex, PBKDF2_ITERATIONS);
  return `${PREFIX}$${PBKDF2_ITERATIONS}$${saltHex}$${derived}`;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The pre-fix unsalted hash, kept only to verify (and then migrate)
 * hashes stored by older versions. Never use for new passwords. */
function legacySimpleHash(password: string): string {
  let h = 0;
  for (let i = 0; i < password.length; i++) {
    h = ((h << 5) - h + password.charCodeAt(i)) | 0;
  }
  return `ph_${Math.abs(h).toString(16)}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (storedHash.startsWith(`${PREFIX}$`)) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10000000) return false;
    const derived = pbkdf2Sha256Hex(password, parts[2], iterations);
    return derived !== '' && timingSafeEqual(derived, parts[3].toLowerCase());
  }
  if (storedHash.startsWith('ph_')) {
    return timingSafeEqual(legacySimpleHash(password), storedHash);
  }
  return false;
}

/** True when the stored hash should be replaced after a successful
 * login: legacy format, or PBKDF2 below the current iteration count. */
export function needsRehash(storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== 'string') return true;
  if (!storedHash.startsWith(`${PREFIX}$`)) return true;
  const iterations = Number(storedHash.split('$')[1]);
  return !Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS;
}
