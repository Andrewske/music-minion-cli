/**
 * Local music library store: the picked SAF root, its file index and the
 * indexing status. Native I/O is injected (createLocalLibraryStore(deps)) so
 * the store logic is testable; the app instance wires expo-file-system.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { walkLibrary } from './indexer';
import type { DirectoryLister } from './indexer';
import { buildIndex, buildLookupMaps, isIndexStale, lookupUri, withoutUri } from './libraryIndex';
import type { LocalIndex, LookupMaps } from './libraryIndex';

export const AUTO_REINDEX_AFTER_MS = 24 * 60 * 60 * 1000;

export type IndexStatus = 'idle' | 'loading' | 'indexing' | 'error';

export interface LocalLibraryDeps {
  list: DirectoryLister;
  pickRoot: () => Promise<string | null>;
  loadIndex: () => Promise<LocalIndex | null>;
  saveIndex: (index: LocalIndex) => void;
  now: () => number;
}

export interface LocalLibraryState {
  index: LocalIndex | null;
  maps: LookupMaps | null;
  status: IndexStatus;
  error: string | null;
  hydrated: boolean;
  hydrate: () => Promise<void>;
  pickRoot: () => Promise<void>;
  reindex: () => Promise<void>;
  /** Re-index in the background when the index is older than 24 h. */
  refreshIfStale: () => Promise<void>;
  dropRelpath: (relpath: string) => void;
  lookup: (relpath: string | null | undefined) => string | null;
}

type Set = StoreApi<LocalLibraryState>['setState'];
type Get = StoreApi<LocalLibraryState>['getState'];

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Swap in a new index and persist it; status is left to the caller. */
function commitIndex(set: Set, deps: LocalLibraryDeps, index: LocalIndex): void {
  set({ index, maps: buildLookupMaps(index) });
  try {
    deps.saveIndex(index);
  } catch (err) {
    set({ error: `Index not saved: ${errorMessage(err)}` });
  }
}

async function runIndex(set: Set, get: Get, deps: LocalLibraryDeps, rootUri: string): Promise<void> {
  if (get().status === 'indexing') return;
  set({ status: 'indexing', error: null });
  try {
    const { entries } = await walkLibrary(rootUri, deps.list);
    set({ status: 'idle' });
    commitIndex(set, deps, buildIndex(rootUri, entries, deps.now()));
  } catch (err) {
    set({ status: 'error', error: `Indexing ${rootUri} failed: ${errorMessage(err)}` });
  }
}

async function hydrateFromDisk(set: Set, deps: LocalLibraryDeps): Promise<void> {
  set({ status: 'loading' });
  try {
    const index = await deps.loadIndex();
    set({ index, maps: index ? buildLookupMaps(index) : null, status: 'idle', hydrated: true });
  } catch (err) {
    set({ status: 'error', error: `Loading index failed: ${errorMessage(err)}`, hydrated: true });
  }
}

export function createLocalLibraryStore(deps: LocalLibraryDeps): UseBoundStore<StoreApi<LocalLibraryState>> {
  return create<LocalLibraryState>()((set, get) => ({
    index: null,
    maps: null,
    status: 'idle',
    error: null,
    hydrated: false,
    hydrate: async (): Promise<void> => {
      if (!get().hydrated) await hydrateFromDisk(set, deps);
    },
    pickRoot: async (): Promise<void> => {
      let rootUri: string | null = null;
      try {
        rootUri = await deps.pickRoot();
      } catch (err) {
        set({ error: `Folder picker failed: ${errorMessage(err)}` });
      }
      if (rootUri) await runIndex(set, get, deps, rootUri);
    },
    reindex: async (): Promise<void> => {
      const rootUri = get().index?.rootUri;
      if (rootUri) await runIndex(set, get, deps, rootUri);
    },
    refreshIfStale: async (): Promise<void> => {
      await get().hydrate();
      const { index } = get();
      if (index && isIndexStale(index, deps.now(), AUTO_REINDEX_AFTER_MS)) await get().reindex();
    },
    dropRelpath: (relpath: string): void => {
      const { index, maps } = get();
      const uri = lookupUri(index, maps, relpath);
      if (index && uri) commitIndex(set, deps, withoutUri(index, uri));
    },
    lookup: (relpath: string | null | undefined): string | null => lookupUri(get().index, get().maps, relpath),
  }));
}
