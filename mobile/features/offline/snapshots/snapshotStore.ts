/**
 * Zustand store over the prepared snapshots: the persisted selection + meta
 * index, refresh state and per-playlist errors. Refreshes are single-flight
 * and need a reachable server (its server_id stamps every snapshot).
 *
 * Files are per server (storage/serverScope.ts): the store holds the index of
 * one server (`serverId`), the known server at hydrate, switched when a
 * refresh runs against another one. Legacy unscoped files migrate on hydrate.
 *
 * A refresh is pinned to the `ServerTarget` validated when it starts: every
 * read goes to a client built for that target's URL, and before each write
 * (snapshot files, index) the validated identity is checked again. If the
 * server changed mid-run, the result is discarded.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { migrateLegacy, scopedFiles, type MigrationSpec, type RawFiles } from '../storage/serverScope';
import type { SnapshotReads } from '../connectivity/pinnedReads';
import { isServerChangedError, type ServerTarget } from '../connectivity/serverTarget';
import { assertCurrent, refreshSelected, type JournalDeps, type RefreshDeps } from './refresh';
import {
  EMPTY_INDEX,
  INDEX_FILE,
  SNAPSHOT_SCHEMA_VERSION,
  comparisonFile,
  defaultSelection,
  playlistFile,
  toggleSelection,
  withSelection,
  type PlaylistSummary,
  type SnapshotIndex,
  type SnapshotMeta,
} from './snapshots';

export interface SnapshotStoreDeps extends JournalDeps {
  readonly readFile: (name: string) => Promise<unknown>;
  readonly writeFile: (name: string, value: unknown) => Promise<void>;
  readonly deleteFile: (name: string) => Promise<void>;
  readonly now: () => number;
  /** The validated, reachable server (id + the URL that validated it), or null. Read once per refresh. */
  readonly getTarget: () => ServerTarget | null;
  /** Reads bound to `target`'s URL (never the mutable default client). */
  readonly readsFor: (target: ServerTarget) => SnapshotReads;
  /** Last validated server_id (persisted), or null before the first probe ever. */
  readonly getKnownServerId: () => string | null;
}

export interface SnapshotStore {
  /** The index of `serverId` (EMPTY_INDEX when none). */
  readonly index: SnapshotIndex;
  /** Server whose snapshots `index` lists; null when no server is known yet. */
  readonly serverId: string | null;
  readonly hydrated: boolean;
  readonly refreshing: boolean;
  readonly errors: Readonly<Record<number, string>>;
  readonly lastError: string | null;
  readonly hydrate: () => Promise<void>;
  /** Show `serverId`'s snapshots (loads its index). No-op when already shown. */
  readonly showServer: (serverId: string | null) => Promise<void>;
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

export const PLAYLIST_MIGRATION: MigrationSpec<SnapshotMeta> = {
  indexFile: INDEX_FILE,
  parse: parseIndex,
  filesOf: (_key, m) => [playlistFile(m.playlistId), comparisonFile(m.playlistId)],
  build: (selection, meta) => ({ ...EMPTY_INDEX, selection: selection?.filter((x) => typeof x === 'number') ?? null, meta }),
};

interface Ctx {
  readonly deps: SnapshotStoreDeps;
  readonly set: Set;
  readonly get: Get;
  readonly cell: { rerun: boolean };
}

const raw = (deps: SnapshotStoreDeps): RawFiles => ({ readFile: deps.readFile, writeFile: deps.writeFile, deleteFile: deps.deleteFile });

const saveIndex = async (ctx: Ctx, serverId: string, index: SnapshotIndex): Promise<void> => {
  ctx.set({ index });
  try {
    await scopedFiles(raw(ctx.deps), serverId).writeFile(INDEX_FILE, index);
  } catch (err) {
    ctx.set({ lastError: `Saving ${INDEX_FILE} failed: ${errorText(err)}` });
  }
};

const runUseServer = async (ctx: Ctx, serverId: string | null): Promise<void> => {
  if (ctx.get().serverId === serverId && ctx.get().hydrated) return;
  if (serverId === null) {
    ctx.set({ serverId: null, index: EMPTY_INDEX, errors: {} });
    return;
  }
  const index = parseIndex(await scopedFiles(raw(ctx.deps), serverId).readFile(INDEX_FILE));
  ctx.set({ serverId, index, errors: {} });
};

/**
 * The run's identity check: the known server must still be the target's, and
 * the store must still show that server's index (a showServer for another
 * one means the index in hand belongs to someone else).
 */
const currentFor = (ctx: Ctx, target: ServerTarget): (() => string | null) => (): string | null =>
  ctx.get().serverId === target.serverId ? ctx.deps.getKnownServerId() : ctx.get().serverId;

/** Refresh deps pinned to `target`: its reads, its file namespace, its identity check. */
const pinnedDeps = (ctx: Ctx, target: ServerTarget): RefreshDeps => ({
  ...ctx.deps,
  ...ctx.deps.readsFor(target),
  ...scopedFiles(raw(ctx.deps), target.serverId),
  currentServerId: currentFor(ctx, target),
});

const refreshOnce = async (ctx: Ctx, target: ServerTarget, ids?: readonly number[]): Promise<void> => {
  const { serverId } = target;
  try {
    await runUseServer(ctx, serverId);
    const deps = pinnedDeps(ctx, target);
    const { index, errors } = await refreshSelected(deps, ctx.get().index, serverId, ids);
    assertCurrent(deps, serverId, 'snapshot index save');
    // Keep a selection toggled while the fetch ran; the next run prunes/fetches for it.
    await saveIndex(ctx, serverId, { ...index, selection: ctx.get().index.selection ?? index.selection });
    ctx.set((s) => ({ errors: ids ? { ...s.errors, ...errors } : errors }));
  } catch (err) {
    const prefix = isServerChangedError(err) ? 'Offline snapshots not updated' : 'Refreshing offline snapshots failed';
    ctx.set({ lastError: `${prefix}: ${errorText(err)}` });
  }
};

const runRefresh = async (ctx: Ctx, ids?: readonly number[]): Promise<void> => {
  const target = ctx.deps.getTarget();
  if (target === null) return;
  if (ctx.get().refreshing) {
    ctx.cell.rerun = true;
    return;
  }
  ctx.set({ refreshing: true, lastError: null });
  await refreshOnce(ctx, target, ids);
  ctx.set({ refreshing: false });
  if (ctx.cell.rerun) {
    ctx.cell.rerun = false;
    await runRefresh(ctx);
  }
};

const runToggle = async (ctx: Ctx, id: number, playlists: readonly PlaylistSummary[]): Promise<void> => {
  const serverId = ctx.get().serverId ?? ctx.deps.getTarget()?.serverId ?? null;
  if (serverId === null) return;
  const current = ctx.get().index.selection ?? defaultSelection(playlists);
  const next = toggleSelection(current, id);
  await saveIndex(ctx, serverId, withSelection(ctx.get().index, next));
  await runRefresh(ctx, next.includes(id) ? [id] : []); // [] prunes the removed playlist's files
};

const runHydrate = async (ctx: Ctx): Promise<void> => {
  if (ctx.get().hydrated) return;
  try {
    await migrateLegacy(raw(ctx.deps), PLAYLIST_MIGRATION);
    await runUseServer(ctx, ctx.deps.getKnownServerId());
  } catch (err) {
    ctx.set({ lastError: `Loading ${INDEX_FILE} failed: ${errorText(err)}` });
  }
  ctx.set({ hydrated: true });
};

export const createSnapshotStore = (deps: SnapshotStoreDeps): UseBoundStore<StoreApi<SnapshotStore>> =>
  create<SnapshotStore>()((set, get) => {
    const ctx: Ctx = { deps, set, get, cell: { rerun: false } };
    return {
      index: EMPTY_INDEX,
      serverId: null,
      hydrated: false,
      refreshing: false,
      errors: {},
      lastError: null,
      hydrate: () => runHydrate(ctx),
      showServer: (serverId) => runUseServer(ctx, serverId),
      refresh: (ids) => runRefresh(ctx, ids),
      toggle: (id, playlists) => runToggle(ctx, id, playlists),
    };
  });
