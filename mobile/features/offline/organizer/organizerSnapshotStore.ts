/**
 * Zustand store over prepared organizer sessions (sibling of the playlist
 * snapshot store): selection + meta index file, the last active-session
 * list, loaded session files, refresh state and per-session errors.
 * Refreshes are single-flight and need a reachable server.
 *
 * Files are per server (storage/serverScope.ts); the store shows one
 * server's sessions (`serverId`). Every session-file write (refresh, live
 * copy, journal fold) runs through one queue, and a fetched copy is written
 * only when it is consistent with the outbox (refreshSessions.writeFetchedSession).
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { ActiveSessionSummary, BucketSession } from '@music-minion/shared';
import type { FetchWindow } from '../outbox/appliedJournal';
import { appliedOf } from '../outbox/outbox';
import type { AppliedRecord } from '../outbox/outboxTypes';
import { migrateLegacy, scopedFiles, type MigrationSpec, type RawFiles } from '../storage/serverScope';
import { appliedOps, applyOps, groupBySession } from './projection';
import {
  defaultSessionSelection, refreshSelectedSessions, withLiveSession, writeFetchedSession, type SessionRefreshDeps,
} from './refreshSessions';
import {
  EMPTY_ORGANIZER_INDEX,
  ORGANIZER_INDEX_FILE,
  parseOrganizerIndex,
  parsePreparedSession,
  sessionFile,
  sessionMetaOf,
  toggleSessionSelection,
  withSessionMeta,
  type OrganizerIndex,
  type PreparedSession,
  type SessionMeta,
} from './sessionSnapshot';

export interface OrganizerSnapshotDeps extends SessionRefreshDeps {
  readonly readFile: (name: string) => Promise<unknown>;
  /** Reachable server_id, or null (offline / unvalidated). */
  readonly getServerId: () => string | null;
  /** Last validated server_id (persisted), or null before the first probe ever. */
  readonly getKnownServerId: () => string | null;
}

export interface OrganizerSnapshotState {
  readonly index: OrganizerIndex;
  /** Server whose prepared sessions `index` lists. */
  readonly serverId: string | null;
  readonly hydrated: boolean;
  readonly refreshing: boolean;
  /** Last GET /buckets/sessions/active result (empty until a refresh ran online). */
  readonly active: readonly ActiveSessionSummary[];
  readonly loaded: Readonly<Record<string, PreparedSession>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly lastError: string | null;
  readonly hydrate: () => Promise<void>;
  readonly showServer: (serverId: string | null) => Promise<void>;
  readonly refresh: (ids?: readonly string[]) => Promise<void>;
  /** `active` supplies the default selection if none was saved yet. */
  readonly toggle: (sessionId: string, active: readonly ActiveSessionSummary[]) => Promise<void>;
  /** Read one prepared session file (cached); null when not prepared for the shown server. */
  readonly load: (sessionId: string) => Promise<PreparedSession | null>;
  /** Store a server copy fetched during `window` of an already-prepared session. No-op otherwise or when stale. */
  readonly saveLive: (session: BucketSession, window: FetchWindow) => Promise<void>;
  /** Fold the outbox's applied journal into the prepared files, then ack it. */
  readonly foldApplied: () => Promise<void>;
}

type Set = StoreApi<OrganizerSnapshotState>['setState'];
type Get = StoreApi<OrganizerSnapshotState>['getState'];

interface Ctx {
  readonly deps: OrganizerSnapshotDeps;
  readonly set: Set;
  readonly get: Get;
  readonly cell: { rerun: boolean; tail: Promise<unknown> };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const ORGANIZER_MIGRATION: MigrationSpec<SessionMeta> = {
  indexFile: ORGANIZER_INDEX_FILE,
  parse: parseOrganizerIndex,
  filesOf: (key) => [sessionFile(key)],
  build: (selection, meta) => ({ ...EMPTY_ORGANIZER_INDEX, selection: selection?.filter((x) => typeof x === 'string') ?? null, meta }),
};

const raw = (deps: OrganizerSnapshotDeps): RawFiles => ({ readFile: deps.readFile, writeFile: deps.writeFile, deleteFile: deps.deleteFile });
const files = (ctx: Ctx, serverId: string): RawFiles => scopedFiles(raw(ctx.deps), serverId);
const scopedDeps = (ctx: Ctx, serverId: string): SessionRefreshDeps => ({ ...ctx.deps, ...files(ctx, serverId) });

/** Session-file writers run one at a time (refresh vs live copy vs fold). */
const serialized = <T>(ctx: Ctx, step: () => Promise<T>): Promise<T> => {
  const run = ctx.cell.tail.then(step);
  ctx.cell.tail = run.catch(() => undefined);
  return run;
};

const saveIndex = async (ctx: Ctx, serverId: string, index: OrganizerIndex): Promise<void> => {
  ctx.set({ index });
  try {
    await files(ctx, serverId).writeFile(ORGANIZER_INDEX_FILE, index);
  } catch (err) {
    ctx.set({ lastError: `Saving ${ORGANIZER_INDEX_FILE} failed: ${errorText(err)}` });
  }
};

const runShowServer = async (ctx: Ctx, serverId: string | null): Promise<void> => {
  if (ctx.get().serverId === serverId && ctx.get().hydrated) return;
  const index = serverId === null ? EMPTY_ORGANIZER_INDEX : parseOrganizerIndex(await files(ctx, serverId).readFile(ORGANIZER_INDEX_FILE));
  ctx.set({ serverId, index, loaded: {}, errors: {}, active: [] });
};

const withLoaded = (ctx: Ctx, prepared: readonly PreparedSession[], keep: OrganizerIndex): Record<string, PreparedSession> => {
  const kept = Object.entries(ctx.get().loaded).filter(([id]) => keep.meta[id] !== undefined);
  return { ...Object.fromEntries(kept), ...Object.fromEntries(prepared.map((p) => [p.sessionId, p])) };
};

const refreshOnce = async (ctx: Ctx, serverId: string, ids?: readonly string[]): Promise<void> => {
  try {
    await runShowServer(ctx, serverId);
    const out = await refreshSelectedSessions(scopedDeps(ctx, serverId), ctx.get().index, serverId, ids);
    // Keep a selection toggled while the fetch ran; the next run prunes/fetches for it.
    await saveIndex(ctx, serverId, { ...out.index, selection: ctx.get().index.selection ?? out.index.selection });
    ctx.set((s) => ({ active: out.active, loaded: withLoaded(ctx, out.prepared, out.index), errors: ids ? { ...s.errors, ...out.errors } : out.errors }));
  } catch (err) {
    ctx.set({ lastError: `Refreshing organizer sessions failed: ${errorText(err)}` });
  }
};

const runRefresh = async (ctx: Ctx, ids?: readonly string[]): Promise<void> => {
  const serverId = ctx.deps.getServerId();
  if (serverId === null) return;
  if (ctx.get().refreshing) {
    ctx.cell.rerun = true;
    return;
  }
  ctx.set({ refreshing: true, lastError: null });
  await serialized(ctx, () => refreshOnce(ctx, serverId, ids));
  ctx.set({ refreshing: false });
  if (ctx.cell.rerun) {
    ctx.cell.rerun = false;
    await runRefresh(ctx);
  }
};

const runToggle = async (ctx: Ctx, id: string, active: readonly ActiveSessionSummary[]): Promise<void> => {
  const serverId = ctx.get().serverId ?? ctx.deps.getServerId();
  if (serverId === null) return;
  const current = ctx.get().index.selection ?? defaultSessionSelection(active);
  const next = toggleSessionSelection(current, id);
  await saveIndex(ctx, serverId, { ...ctx.get().index, selection: next });
  await runRefresh(ctx, next.includes(id) ? [id] : []); // [] prunes the removed session's file
};

const readPrepared = async (ctx: Ctx, serverId: string, id: string): Promise<PreparedSession | null> => {
  const prepared = parsePreparedSession(await files(ctx, serverId).readFile(sessionFile(id)), id);
  return prepared && prepared.serverId === serverId ? prepared : null;
};

const runLoad = async (ctx: Ctx, id: string): Promise<PreparedSession | null> => {
  const { loaded, index, serverId } = ctx.get();
  if (loaded[id]) return loaded[id];
  if (serverId === null || index.meta[id] === undefined) return null;
  try {
    const prepared = await readPrepared(ctx, serverId, id);
    if (prepared && ctx.get().serverId === serverId) ctx.set((s) => ({ loaded: { ...s.loaded, [id]: prepared } }));
    return prepared;
  } catch (err) {
    ctx.set({ lastError: `Loading organizer session ${id} failed: ${errorText(err)}` });
    return null;
  }
};

const remember = async (ctx: Ctx, next: PreparedSession): Promise<void> => {
  ctx.set((s) => ({ loaded: { ...s.loaded, [next.sessionId]: next } }));
  await saveIndex(ctx, next.serverId, withSessionMeta(ctx.get().index, sessionMetaOf(next)));
};

/** A stale live copy (a write landed or flew during its fetch) is skipped; the journal fold covers it. */
const runSaveLive = async (ctx: Ctx, session: BucketSession, w: FetchWindow): Promise<void> => {
  const prev = await runLoad(ctx, session.id);
  if (!prev) return;
  try {
    await remember(ctx, await writeFetchedSession(scopedDeps(ctx, prev.serverId), withLiveSession(prev, session, w.endedAt), w));
  } catch {
    // Not consistent with the outbox: keep the file we have.
  }
};

const foldSession = async (ctx: Ctx, sessionId: string, records: readonly AppliedRecord[]): Promise<void> => {
  const prev = await runLoad(ctx, sessionId);
  if (prev) {
    const next = { ...prev, session: applyOps(prev.session, appliedOps(records)) };
    await files(ctx, prev.serverId).writeFile(sessionFile(sessionId), next);
    await remember(ctx, next);
  }
  await ctx.deps.ackApplied(records.map((r) => r.id)); // unprepared: nothing to incorporate
};

/** Organizer records for the shown server, by session. Assign/unassign replay is idempotent, so a crash before the ack is harmless. */
const runFold = async (ctx: Ctx): Promise<void> => {
  const serverId = ctx.get().serverId;
  if (serverId === null) return;
  const records = appliedOf(await ctx.deps.getOutboxLog()).filter((r) => r.serverId === serverId);
  const bySession = groupBySession(appliedOps(records));
  for (const [sessionId, ops] of bySession) {
    const ids = new Set(ops.map((o) => o.id));
    await foldSession(ctx, sessionId, records.filter((r) => ids.has(r.id)));
  }
};

const runHydrate = async (ctx: Ctx): Promise<void> => {
  if (ctx.get().hydrated) return;
  try {
    await migrateLegacy(raw(ctx.deps), ORGANIZER_MIGRATION);
    await runShowServer(ctx, ctx.deps.getKnownServerId());
  } catch (err) {
    ctx.set({ lastError: `Loading ${ORGANIZER_INDEX_FILE} failed: ${errorText(err)}` });
  }
  ctx.set({ hydrated: true });
};

export const createOrganizerSnapshotStore = (deps: OrganizerSnapshotDeps): UseBoundStore<StoreApi<OrganizerSnapshotState>> =>
  create<OrganizerSnapshotState>()((set, get) => {
    const ctx: Ctx = { deps, set, get, cell: { rerun: false, tail: Promise.resolve() } };
    return {
      index: EMPTY_ORGANIZER_INDEX,
      serverId: null,
      hydrated: false,
      refreshing: false,
      active: [],
      loaded: {},
      errors: {},
      lastError: null,
      hydrate: () => runHydrate(ctx),
      showServer: (serverId) => runShowServer(ctx, serverId),
      refresh: (ids) => runRefresh(ctx, ids),
      toggle: (id, active) => runToggle(ctx, id, active),
      load: (id) => runLoad(ctx, id),
      saveLive: (session, w) => serialized(ctx, () => runSaveLive(ctx, session, w)),
      foldApplied: () => serialized(ctx, () => runFold(ctx)),
    };
  });
