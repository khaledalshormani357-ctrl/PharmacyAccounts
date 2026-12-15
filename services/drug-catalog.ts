import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSharedSupabaseClient } from '@/template/core/client';
import type { DrugCatalogSearchable } from './drug-catalog-utils';

export interface DrugCatalogRecord extends DrugCatalogSearchable {
  generic_name: string | null;
  active_ingredient: string | null;
  strength: string | null;
  dosage_form: string | null;
  base_unit: string | null;
  selling_unit: string | null;
  pack_size: number | null;
  category_id: string | null;
  category_ar: string | null;
  category_en: string | null;
  manufacturer_id: string | null;
  manufacturer_name: string | null;
  country_of_origin: string | null;
  is_active: boolean;
}

export type DrugCatalogSource = 'empty' | 'cache' | 'remote';
export interface DrugCatalogLoad {
  records: DrugCatalogRecord[];
  source: DrugCatalogSource;
  syncedAt: number | null;
}

interface CatalogCache {
  schema_version: 1;
  synced_at: number;
  records: DrugCatalogRecord[];
}

interface CatalogDb {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: unknown[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params?: unknown[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params?: unknown[]): Promise<T | null>;
}

const CACHE_KEY = '@pharmacyaccounts/drug-catalog/v1';
const CACHE_SCHEMA_VERSION = 1;
const PAGE_SIZE = 500;
const SELECT_COLUMNS = [
  'source_id', 'source_code', 'trade_name_ar', 'trade_name_en', 'generic_name',
  'active_ingredient', 'strength', 'dosage_form', 'base_unit', 'selling_unit',
  'pack_size', 'category_id', 'category_ar', 'category_en', 'manufacturer_id',
  'manufacturer_name', 'country_of_origin', 'is_active',
].join(',');

let memoryRecords: DrugCatalogRecord[] | null = null;
let catalogDbPromise: Promise<CatalogDb | null> | null = null;

const isNative = () => (globalThis as any).navigator?.product === 'ReactNative';

async function getCatalogDb(): Promise<CatalogDb | null> {
  if (!isNative()) return null;
  if (!catalogDbPromise) {
    catalogDbPromise = (async () => {
      try {
        const moduleName = 'expo-sqlite';
        const mod = await import(moduleName);
        const open = mod.openDatabaseAsync ?? mod.default?.openDatabaseAsync;
        if (typeof open !== 'function') return null;
        const db = await open('pharmacy.db') as CatalogDb;
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS drug_catalog_cache (
            source_id TEXT PRIMARY KEY NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS drug_catalog_cache_meta (
            id INTEGER PRIMARY KEY NOT NULL,
            schema_version INTEGER NOT NULL,
            synced_at INTEGER NOT NULL
          );
        `);
        return db;
      } catch {
        catalogDbPromise = null;
        return null;
      }
    })();
  }
  return catalogDbPromise;
}

async function readSqliteCache(): Promise<CatalogCache | null> {
  const db = await getCatalogDb();
  if (!db) return null;
  try {
    const meta = await db.getFirstAsync<{ schema_version: number; synced_at: number }>(
      'SELECT schema_version, synced_at FROM drug_catalog_cache_meta WHERE id = 1',
    );
    const rows = await db.getAllAsync<{ record_json: string }>(
      'SELECT record_json FROM drug_catalog_cache ORDER BY source_id',
    );
    if (!meta || meta.schema_version !== CACHE_SCHEMA_VERSION || !rows.length) return null;
    const records = rows.map(row => JSON.parse(row.record_json) as DrugCatalogRecord);
    return { schema_version: 1, synced_at: meta.synced_at, records };
  } catch {
    return null;
  }
}

async function writeSqliteCache(cache: CatalogCache): Promise<boolean> {
  const db = await getCatalogDb();
  if (!db) return false;
  try {
    await db.execAsync('BEGIN IMMEDIATE');
    await db.execAsync('DELETE FROM drug_catalog_cache');
    for (const record of cache.records) {
      await db.runAsync(
        'INSERT INTO drug_catalog_cache (source_id, record_json) VALUES (?, ?)',
        [record.source_id, JSON.stringify(record)],
      );
    }
    await db.runAsync(
      'INSERT OR REPLACE INTO drug_catalog_cache_meta (id, schema_version, synced_at) VALUES (1, ?, ?)',
      [cache.schema_version, cache.synced_at],
    );
    await db.execAsync('COMMIT');
    return true;
  } catch {
    try { await db.execAsync('ROLLBACK'); } catch { /* ignore rollback failure */ }
    return false;
  }
}

async function readLegacyCache(): Promise<CatalogCache | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CatalogCache;
    if (parsed.schema_version !== 1 || !Array.isArray(parsed.records)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function readCache(): Promise<CatalogCache | null> {
  const sqliteCache = await readSqliteCache();
  if (sqliteCache?.records.length) return sqliteCache;

  const legacyCache = await readLegacyCache();
  if (legacyCache?.records.length) {
    // One-time migration from the old large AsyncStorage JSON blob.
    if (await writeSqliteCache(legacyCache)) {
      try { await AsyncStorage.removeItem(CACHE_KEY); } catch { /* best effort */ }
    }
    return legacyCache;
  }
  return null;
}

async function writeCache(cache: CatalogCache): Promise<void> {
  if (await writeSqliteCache(cache)) return;
  // Web and older fallback builds retain the previous persistent mechanism.
  try { await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* best effort */ }
}

export async function getLocalDrugCatalog(): Promise<DrugCatalogLoad> {
  if (memoryRecords?.length) return { records: memoryRecords, source: 'cache', syncedAt: null };
  const cache = await readCache();
  if (cache?.records.length) {
    memoryRecords = cache.records;
    return { records: cache.records, source: 'cache', syncedAt: cache.synced_at || null };
  }
  memoryRecords = [];
  return { records: [], source: 'empty', syncedAt: null };
}

/** Local data is always usable; Supabase is only an optional refresh source. */
export async function refreshRemoteDrugCatalog(force = false): Promise<DrugCatalogLoad | null> {
  const cached = await readCache();
  if (!force && cached?.records.length) {
    memoryRecords = cached.records;
    return { records: cached.records, source: 'cache', syncedAt: cached.synced_at };
  }

  try {
    const client = getSharedSupabaseClient();
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    if (sessionError || !sessionData.session) return null;

    const records: DrugCatalogRecord[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await client
        .from('drug_catalog')
        .select(SELECT_COLUMNS)
        .eq('is_active', true)
        .order('source_code', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data || []) as unknown as DrugCatalogRecord[];
      if (!page.length) break;
      records.push(...page.map(record => ({
        ...record,
        pack_size: record.pack_size == null ? null : Number(record.pack_size),
      })));
      if (page.length < PAGE_SIZE) break;
      if (records.length > 10000) throw new Error('Catalog page limit exceeded');
    }

    if (!records.length || records.some(record => !record.source_id || !record.trade_name_ar)) return null;
    const syncedAt = Date.now();
    memoryRecords = records;
    await writeCache({ schema_version: 1, synced_at: syncedAt, records });
    return { records, source: 'remote', syncedAt };
  } catch {
    return null;
  }
}

export async function getDrugCatalogItem(sourceId: string): Promise<DrugCatalogRecord | null> {
  const local = await getLocalDrugCatalog();
  const found = local.records.find(record => record.source_id === sourceId);
  if (found) return found;
  const remote = await refreshRemoteDrugCatalog(true);
  return remote?.records.find(record => record.source_id === sourceId) || null;
}
