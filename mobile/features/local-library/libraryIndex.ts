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

/** Folder-boundary suffix -> URI, or null when ambiguous. */
export type SuffixMap = ReadonlyMap<string, string | null>;

export interface LookupMaps {
  caseFold: CaseFoldMap;
  suffix: SuffixMap;
}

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
 * Index keys by every proper suffix at a folder boundary (still containing a
 * folder), so a backend relpath matches whichever parent folder was picked:
 * picking `Music` gives `EDM/2026/x.mp3` while the pi's root is `Music/EDM`
 * and sends `2026/x.mp3`. Colliding suffixes map to null (ambiguous).
 */
export function buildSuffixMap(index: LocalIndex): SuffixMap {
  const map = new Map<string, string | null>();
  for (const [relpath, uri] of Object.entries(index.entries)) {
    for (const suffix of folderSuffixes(relpath)) map.set(suffix, map.has(suffix) ? null : uri);
  }
  return map;
}

function folderSuffixes(relpath: string): string[] {
  const parts = relpath.split('/');
  return parts.slice(1, -1).map((_, i) => parts.slice(i + 1).join('/'));
}

/** The relpath minus leading folders, longest first (picked folder is deeper than the pi's root). */
function strippedCandidates(relpath: string): string[] {
  return folderSuffixes(relpath);
}

/**
 * URI for a backend relpath: exact NFC match, then an unambiguous
 * case-insensitive match, then a match ignoring leading folders on either
 * side (picked folder above or below the pi's library root).
 */
export function lookupUri(
  index: LocalIndex | null,
  maps: LookupMaps | null,
  relpath: string | null | undefined,
): string | null {
  if (!index || !relpath) return null;
  const key = normalizeRelpath(relpath);
  const exact = index.entries[key];
  if (exact !== undefined) return exact;
  const folded = maps?.caseFold.get(key.toLowerCase());
  if (folded) return folded;
  const bySuffix = maps?.suffix.get(key);
  if (bySuffix) return bySuffix;
  const stripped = strippedCandidates(key).find((c) => index.entries[c] !== undefined);
  return stripped === undefined ? null : index.entries[stripped];
}

export function buildLookupMaps(index: LocalIndex): LookupMaps {
  return { caseFold: buildCaseFoldMap(index), suffix: buildSuffixMap(index) };
}

/** Copy of the index without the file at `uri` (a local file that failed to play). */
export function withoutUri(index: LocalIndex, uri: string): LocalIndex {
  const entries = Object.fromEntries(Object.entries(index.entries).filter(([, u]) => u !== uri));
  return { ...index, entries, count: Object.keys(entries).length };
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
