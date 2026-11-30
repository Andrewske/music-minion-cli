/**
 * Zustand store over the prepared snapshots: the persisted selection + meta
 * index, refresh state and per-playlist errors. Refreshes are single-flight
 * and need a reachable server (its server_id stamps every snapshot).
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { refreshSelected, type RefreshDeps } from './refresh';
import {
  EMPTY_INDEX,
  INDEX_FILE,
  SNAPSHOT_SCHEMA_VERSION,
  defaultSelection,
  toggleSelection,
  withSelection,
  type PlaylistSummary,
  type SnapshotIndex,
} from './snapshots';

export interface SnapshotStoreDeps extends RefreshDeps {
  readonly readFile: (name: string) => Promise<unknown>;
  /** Reachable server_id, or null (offline / unvalidated). */
  readonly getServerId: () => string | null;
}

export interface SnapshotStore {
  readonly index: SnapshotIndex;
  readonly hydrated: boolean;
  readonly refreshing: boolean;
  readonly errors: Readonly<Record<number, string>>;
  readonly lastError: string | null;
  readonly hydrate: () => Promise<void>;
  /** Refresh selected snapshots (or only `ids`). No-op while offline. */
  readonly refresh: (ids?: readonly number[]) => Promise<void>;
  /** `playlists` supplies the default selection if none was saved yet. */
  readonly toggle: (id: number, playlists: readonly PlaylistSummary[]) => Promise<void>;
}

type Set = StoreApi<SnapshotStore>['setState'];
type Get = StoreApi<SnapshotStore>['getState'];

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const parseIndex = (raw: unknown): SnapshotIndex => {
  if (!isRecord(raw) || raw.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || !isRecord(raw.meta)) return EMPTY_INDEX;
  const selection = Array.isArray(raw.selection) ? raw.selection.filter((x): x is number => typeof x === 'number') : null;
  return { schemaVersion: SNAPSHOT_SCHEMA_VERSION, selection, meta: raw.meta as SnapshotIndex['meta'] };
};

const saveIndex = async (deps: SnapshotStoreDeps, set: Set, index: SnapshotIndex): Promise<void> => {
  set({ index });
  try {
    await deps.writeFile(INDEX_FILE, index);
  } catch (err) {
    set({ lastError: `Saving ${INDEX_FILE} failed: ${errorText(err)}` });
  }
};

/** A refresh requested mid-run is replayed (as a full refresh) when the run ends. */
interface RefreshCell {
  rerun: boolean;
}

const refreshOnce = async (deps: SnapshotStoreDeps, set: Set, get: Get, serverId: string, ids?: readonly number[]): Promise<void> => {
  try {
    const { index, errors } = await refreshSelected(deps, get().index, serverId, ids);
    // Keep a selection toggled while the fetch ran; the next run prunes/fetches for it.
    await saveIndex(deps, set, { ...index, selection: get().index.selection ?? index.selection });
    set((s) => ({ errors: ids ? { ...s.errors, ...errors } : errors }));
  } catch (err) {
    set({ lastError: `Refreshing offline snapshots failed: ${errorText(err)}` });
  }
};

const runRefresh = async (deps: SnapshotStoreDeps, set: Set, get: Get, cell: RefreshCell, ids?: readonly number[]): Promise<void> => {
  const serverId = deps.getServerId();
  if (serverId === null) return;
  if (get().refreshing) {
    cell.rerun = true;
    return;
  }
  set({ refreshing: true, lastError: null });
  await refreshOnce(deps, set, get, serverId, ids);
  set({ refreshing: false });
  if (cell.rerun) {
    cell.rerun = false;
    await runRefresh(deps, set, get, cell);
  }
};

const runToggle = async (deps: SnapshotStoreDeps, set: Set, get: Get, id: number, playlists: readonly PlaylistSummary[]): Promise<void> => {
  const current = get().index.selection ?? defaultSelection(playlists);
  const next = toggleSelection(current, id);
  await saveIndex(deps, set, withSelection(get().index, next));
  if (next.includes(id)) await get().refresh([id]);
  else await get().refresh([]); // prunes the removed playlist's files
};

export const createSnapshotStore = (deps: SnapshotStoreDeps): UseBoundStore<StoreApi<SnapshotStore>> =>
  create<SnapshotStore>()((set, get) => {
    const cell: RefreshCell = { rerun: false };
    return {
      index: EMPTY_INDEX,
      hydrated: false,
      refreshing: false,
      errors: {},
      lastError: null,
      hydrate: async () => {
        if (get().hydrated) return;
        try {
          set({ index: parseIndex(await deps.readFile(INDEX_FILE)), hydrated: true });
        } catch (err) {
          set({ hydrated: true, lastError: `Loading ${INDEX_FILE} failed: ${errorText(err)}` });
        }
      },
      refresh: (ids) => runRefresh(deps, set, get, cell, ids),
      toggle: (id, playlists) => runToggle(deps, set, get, id, playlists),
    };
  });
