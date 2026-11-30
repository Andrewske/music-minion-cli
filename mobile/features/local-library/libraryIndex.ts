/**
 * The on-device library index: NFC relpath -> SAF content:// URI.
 * Pure data + lookups; persistence lives in indexStorage.ts.
 */
import { normalizeRelpath } from './relpath';

export const INDEX_SCHEMA_VERSION = 1;

export interface LocalIndex {
  schemaVersion: number;
  rootUri: string;
  indexedAt: number;
  count: number;
  /** NFC relpath -> original URI (kept verbatim for playback). */
  entries: Record<string, string>;
}

/** Lowercased relpath -> URI, or null when two files collide on case. */
export type CaseFoldMap = ReadonlyMap<string, string | null>;

export interface IndexEntry {
  relpath: string;
  uri: string;
}

export function buildIndex(rootUri: string, items: readonly IndexEntry[], now: number): LocalIndex {
  const entries: Record<string, string> = {};
  for (const { relpath, uri } of items) entries[normalizeRelpath(relpath)] = uri;
  return { schemaVersion: INDEX_SCHEMA_VERSION, rootUri, indexedAt: now, count: Object.keys(entries).length, entries };
}

export function buildCaseFoldMap(index: LocalIndex): CaseFoldMap {
  const map = new Map<string, string | null>();
  for (const [relpath, uri] of Object.entries(index.entries)) {
    const key = relpath.toLowerCase();
    map.set(key, map.has(key) ? null : uri);
  }
  return map;
}

/**
 * URI for a backend relpath: exact NFC match first, then a case-insensitive
 * match only when it is unambiguous (ambiguous collisions return null).
 */
export function lookupUri(
  index: LocalIndex | null,
  caseFold: CaseFoldMap | null,
  relpath: string | null | undefined,
): string | null {
  if (!index || !relpath) return null;
  const key = normalizeRelpath(relpath);
  const exact = index.entries[key];
  if (exact !== undefined) return exact;
  return caseFold?.get(key.toLowerCase()) ?? null;
}

/** Copy of the index without `relpath` (a local file that failed to play). */
export function withoutRelpath(index: LocalIndex, relpath: string): LocalIndex {
  const key = normalizeRelpath(relpath);
  const exactKey = key in index.entries ? key : findCaseInsensitiveKey(index, key);
  if (exactKey === null) return index;
  const entries = { ...index.entries };
  delete entries[exactKey];
  return { ...index, entries, count: Object.keys(entries).length };
}

function findCaseInsensitiveKey(index: LocalIndex, key: string): string | null {
  const lower = key.toLowerCase();
  const matches = Object.keys(index.entries).filter((k) => k.toLowerCase() === lower);
  return matches.length === 1 ? matches[0] : null;
}

/** True when the index is missing or older than `maxAgeMs`. */
export function isIndexStale(index: LocalIndex | null, now: number, maxAgeMs: number): boolean {
  return !index || now - index.indexedAt > maxAgeMs;
}

/** Validate parsed JSON from disk; anything unexpected is discarded. */
export function parseStoredIndex(raw: unknown): LocalIndex | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Partial<LocalIndex>;
  if (candidate.schemaVersion !== INDEX_SCHEMA_VERSION) return null;
  if (typeof candidate.rootUri !== 'string' || typeof candidate.indexedAt !== 'number') return null;
  if (typeof candidate.entries !== 'object' || candidate.entries === null) return null;
  const entries = candidate.entries;
  return { schemaVersion: INDEX_SCHEMA_VERSION, rootUri: candidate.rootUri, indexedAt: candidate.indexedAt, count: Object.keys(entries).length, entries };
}
