/**
 * Zustand store over prepared organizer sessions (sibling of the playlist
 * snapshot store): selection + meta index file, the last active-session
 * list, loaded session files, refresh state and per-session errors.
 * Refreshes are single-flight and need a reachable server.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { ActiveSessionSummary, BucketSession } from '@music-minion/shared';
import { applyOps, groupBySession, type OrganizerOp } from './projection';
import { defaultSessionSelection, refreshSelectedSessions, withLiveSession, type SessionRefreshDeps } from './refreshSessions';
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
} from './sessionSnapshot';

export interface OrganizerSnapshotDeps extends SessionRefreshDeps {
  readonly readFile: (name: string) => Promise<unknown>;
  /** Reachable server_id, or null (offline / unvalidated). */
  readonly getServerId: () => string | null;
}

export interface OrganizerSnapshotState {
  readonly index: OrganizerIndex;
  readonly hydrated: boolean;
  readonly refreshing: boolean;
  /** Last GET /buckets/sessions/active result (empty until a refresh ran online). */
  readonly active: readonly ActiveSessionSummary[];
  readonly loaded: Readonly<Record<string, PreparedSession>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly lastError: string | null;
  readonly hydrate: () => Promise<void>;
  readonly refresh: (ids?: readonly string[]) => Promise<void>;
  /** `active` supplies the default selection if none was saved yet. */
  readonly toggle: (sessionId: string, active: readonly ActiveSessionSummary[]) => Promise<void>;
  /** Read one prepared session file (cached); null when not prepared. */
  readonly load: (sessionId: string) => Promise<PreparedSession | null>;
  /** Store a fresher server copy of an already-prepared session. No-op otherwise. */
  readonly saveLive: (session: BucketSession) => Promise<void>;
  /** Fold ops the server just applied into the prepared files, so going offline later still shows them. */
  readonly foldSettled: (ops: readonly OrganizerOp[]) => Promise<void>;
}

type Set = StoreApi<OrganizerSnapshotState>['setState'];
type Get = StoreApi<OrganizerSnapshotState>['getState'];

interface Ctx {
  readonly deps: OrganizerSnapshotDeps;
  readonly set: Set;
  readonly get: Get;
  readonly cell: { rerun: boolean };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const saveIndex = async (ctx: Ctx, index: OrganizerIndex): Promise<void> => {
  ctx.set({ index });
  try {
    await ctx.deps.writeFile(ORGANIZER_INDEX_FILE, index);
  } catch (err) {
    ctx.set({ lastError: `Saving ${ORGANIZER_INDEX_FILE} failed: ${errorText(err)}` });
  }
};

const withLoaded = (ctx: Ctx, prepared: readonly PreparedSession[], keep: OrganizerIndex): Record<string, PreparedSession> => {
  const kept = Object.entries(ctx.get().loaded).filter(([id]) => keep.meta[id] !== undefined);
  return { ...Object.fromEntries(kept), ...Object.fromEntries(prepared.map((p) => [p.sessionId, p])) };
};

const refreshOnce = async (ctx: Ctx, serverId: string, ids?: readonly string[]): Promise<void> => {
  try {
    const out = await refreshSelectedSessions(ctx.deps, ctx.get().index, serverId, ids);
    // Keep a selection toggled while the fetch ran; the next run prunes/fetches for it.
    await saveIndex(ctx, { ...out.index, selection: ctx.get().index.selection ?? out.index.selection });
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
  await refreshOnce(ctx, serverId, ids);
  ctx.set({ refreshing: false });
  if (ctx.cell.rerun) {
    ctx.cell.rerun = false;
    await runRefresh(ctx);
  }
};

const runToggle = async (ctx: Ctx, id: string, active: readonly ActiveSessionSummary[]): Promise<void> => {
  const current = ctx.get().index.selection ?? defaultSessionSelection(active);
  const next = toggleSessionSelection(current, id);
  await saveIndex(ctx, { ...ctx.get().index, selection: next });
  await runRefresh(ctx, next.includes(id) ? [id] : []); // [] prunes the removed session's file
};

const runLoad = async (ctx: Ctx, id: string): Promise<PreparedSession | null> => {
  const cached = ctx.get().loaded[id];
  if (cached) return cached;
  if (ctx.get().index.meta[id] === undefined) return null;
  try {
    const prepared = parsePreparedSession(await ctx.deps.readFile(sessionFile(id)), id);
    if (prepared) ctx.set((s) => ({ loaded: { ...s.loaded, [id]: prepared } }));
    return prepared;
  } catch (err) {
    ctx.set({ lastError: `Loading organizer session ${id} failed: ${errorText(err)}` });
    return null;
  }
};

const runSaveLive = async (ctx: Ctx, session: BucketSession): Promise<void> => {
  const prev = await runLoad(ctx, session.id);
  if (!prev) return;
  const next = withLiveSession(prev, session, ctx.deps.now());
  try {
    await ctx.deps.writeFile(sessionFile(session.id), next);
    ctx.set((s) => ({ loaded: { ...s.loaded, [session.id]: next } }));
    await saveIndex(ctx, withSessionMeta(ctx.get().index, sessionMetaOf(next)));
  } catch (err) {
    ctx.set({ lastError: `Saving organizer session ${session.id} failed: ${errorText(err)}` });
  }
};

const runFold = async (ctx: Ctx, ops: readonly OrganizerOp[]): Promise<void> => {
  for (const [sessionId, sessionOps] of groupBySession(ops)) {
    const prev = await runLoad(ctx, sessionId);
    if (prev) await runSaveLive(ctx, applyOps(prev.session, sessionOps));
  }
};

const runHydrate = async (ctx: Ctx): Promise<void> => {
  if (ctx.get().hydrated) return;
  try {
    ctx.set({ index: parseOrganizerIndex(await ctx.deps.readFile(ORGANIZER_INDEX_FILE)), hydrated: true });
  } catch (err) {
    ctx.set({ hydrated: true, lastError: `Loading ${ORGANIZER_INDEX_FILE} failed: ${errorText(err)}` });
  }
};

export const createOrganizerSnapshotStore = (deps: OrganizerSnapshotDeps): UseBoundStore<StoreApi<OrganizerSnapshotState>> =>
  create<OrganizerSnapshotState>()((set, get) => {
    const ctx: Ctx = { deps, set, get, cell: { rerun: false } };
    return {
      index: EMPTY_ORGANIZER_INDEX,
      hydrated: false,
      refreshing: false,
      active: [],
      loaded: {},
      errors: {},
      lastError: null,
      hydrate: () => runHydrate(ctx),
      refresh: (ids) => runRefresh(ctx, ids),
      toggle: (id, active) => runToggle(ctx, id, active),
      load: (id) => runLoad(ctx, id),
      saveLive: (session) => runSaveLive(ctx, session),
      foldSettled: (ops) => runFold(ctx, ops),
    };
  });
