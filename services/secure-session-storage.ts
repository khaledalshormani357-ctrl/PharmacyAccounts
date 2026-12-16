// Secure session storage for the Supabase auth session.
//
// Expo SecureStore (iOS Keychain / Android Keystore-backed) refuses
// values larger than ~2048 bytes, and a Supabase session (access JWT +
// refresh token + user) routinely exceeds that. So the value is split
// into small chunks, each stored as its own SecureStore entry, with a
// manifest entry recording the chunk count. Nothing session-shaped is
// left in AsyncStorage: a legacy plaintext value found there (written
// by older builds) is migrated into SecureStore on first read and then
// deleted from AsyncStorage.
//
// The backends are injectable so the chunking/migration logic is unit
// tested in Node with in-memory fakes; production wiring lives in
// template/core/client.ts.

export interface SecureBackend {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
  isAvailableAsync(): Promise<boolean>;
}

export interface LegacyBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

// 400 UTF-16 code units worst-case encode to 1600 UTF-8 bytes
// (4 bytes/unit), safely under SecureStore's ~2048-byte limit.
export const SECURE_CHUNK_CHARS = 400;

const MANIFEST_SUFFIX = '.manifest';
const CHUNK_SUFFIX = '.chunk.';

interface Manifest {
  v: 1;
  chunks: number;
  // Chunks are written under a fresh generation and the manifest flips
  // to it last, so a crash mid-write leaves the old complete value
  // readable instead of a torn mix.
  gen: string;
}

/** SecureStore keys allow only [A-Za-z0-9._-]; map anything else. */
export function sanitizeSecureKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function splitChunks(value: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + SECURE_CHUNK_CHARS, value.length);
    // Never split a surrogate pair across chunks.
    if (end < value.length) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks.length > 0 ? chunks : [''];
}

export class SecureSessionStorage {
  constructor(
    private secure: SecureBackend,
    private legacy: LegacyBackend,
  ) {}

  private manifestKey(key: string): string {
    return sanitizeSecureKey(key) + MANIFEST_SUFFIX;
  }

  private chunkKey(key: string, gen: string, index: number): string {
    return sanitizeSecureKey(key) + '.g' + gen + CHUNK_SUFFIX + index;
  }

  private async readManifest(key: string): Promise<Manifest | null> {
    try {
      const raw = await this.secure.getItemAsync(this.manifestKey(key));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<Manifest>;
      if (parsed.v !== 1 || typeof parsed.chunks !== 'number' || parsed.chunks < 1) return null;
      return { v: 1, chunks: parsed.chunks, gen: typeof parsed.gen === 'string' ? parsed.gen : '0' };
    } catch {
      return null;
    }
  }

  async getItem(key: string): Promise<string | null> {
    if (!(await this.secure.isAvailableAsync().catch(() => false))) {
      return this.legacy.getItem(key);
    }
    const manifest = await this.readManifest(key);
    if (manifest) {
      const parts: string[] = [];
      for (let i = 0; i < manifest.chunks; i++) {
        const part = await this.secure.getItemAsync(this.chunkKey(key, manifest.gen, i)).catch(() => null);
        if (part === null) {
          // Torn/corrupt entry (e.g. restored backup without keychain):
          // drop it so the user signs in again instead of failing forever.
          await this.removeItem(key).catch(() => undefined);
          return null;
        }
        parts.push(part);
      }
      return parts.join('');
    }
    // One-time migration of a legacy plaintext value from AsyncStorage.
    const legacyValue = await this.legacy.getItem(key).catch(() => null);
    if (legacyValue !== null) {
      await this.setItem(key, legacyValue);
      await this.legacy.removeItem(key).catch(() => undefined);
      return legacyValue;
    }
    return null;
  }

  async setItem(key: string, value: string): Promise<void> {
    if (!(await this.secure.isAvailableAsync().catch(() => false))) {
      await this.legacy.setItem(key, value);
      return;
    }
    const previous = await this.readManifest(key);
    const chunks = splitChunks(value);
    const gen = Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
    for (let i = 0; i < chunks.length; i++) {
      await this.secure.setItemAsync(this.chunkKey(key, gen, i), chunks[i]);
    }
    const manifest: Manifest = { v: 1, chunks: chunks.length, gen };
    await this.secure.setItemAsync(this.manifestKey(key), JSON.stringify(manifest));
    if (previous && previous.gen !== gen) {
      for (let i = 0; i < previous.chunks; i++) {
        await this.secure.deleteItemAsync(this.chunkKey(key, previous.gen, i)).catch(() => undefined);
      }
    }
    // A fresh secure write supersedes any legacy plaintext copy.
    await this.legacy.removeItem(key).catch(() => undefined);
  }

  async removeItem(key: string): Promise<void> {
    const manifest = await this.readManifest(key);
    if (manifest) {
      for (let i = 0; i < manifest.chunks; i++) {
        await this.secure.deleteItemAsync(this.chunkKey(key, manifest.gen, i)).catch(() => undefined);
      }
    }
    await this.secure.deleteItemAsync(this.manifestKey(key)).catch(() => undefined);
    await this.legacy.removeItem(key).catch(() => undefined);
  }
}
