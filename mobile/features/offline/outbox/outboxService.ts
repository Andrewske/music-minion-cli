/**
 * The app's outbox front door: wraps the singleton drainer, mirrors its log
 * into a zustand store for the Sync issues UI, and re-runs a drain when the
 * drainer reports a backoff window.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { Drainer, DrainResult } from './drainer';
import { blockedIds, quarantined, type DiscardResult } from './outbox';
import { EMPTY_LOG, type EnqueueOptions, type OutboxEntry, type OutboxLog } from './outboxTypes';

export interface OutboxUiState {
  readonly log: OutboxLog;
  readonly loadError: string | null;
  readonly lastDrain: DrainResult | null;
}

export type SyncIssueKind = 'conflict' | 'failed' | 'stale' | 'quarantined' | 'unsupported' | 'blocked';

export interface SyncIssue {
  readonly entry: OutboxEntry;
  readonly kind: SyncIssueKind;
}

/** What the user can do about each kind (Sync issues buttons). */
export const ISSUE_ACTIONS: Record<SyncIssueKind, readonly ('reissue' | 'retry' | 'discard')[]> = {
  conflict: ['reissue', 'discard'],
  failed: ['reissue', 'discard'],
  stale: ['reissue', 'discard'],
  quarantined: ['discard'],
  unsupported: ['retry', 'discard'],
  blocked: ['retry', 'discard'],
};

const OWN_STATE_KIND: Partial<Record<OutboxEntry['state'], SyncIssueKind>> = {
  conflict: 'conflict',
  failed: 'failed',
  stale: 'stale',
};

/** Kind of an entry for this server, or null when it drains on its own. */
const ownKind = (e: OutboxEntry, waiting: ReadonlySet<string>): SyncIssueKind | null => {
  const byState = OWN_STATE_KIND[e.state];
  if (byState) return byState;
  if (e.state !== 'pending') return null;
  if (e.holdReason) return e.holdReason;
  return waiting.has(e.id) ? 'blocked' : null;
};

/**
 * Entries the user should see: conflicts, failures, stale sends, entries for
 * another server, and pending ones held back (unsupported kind, blocked behind
 * an earlier failure on the same item).
 */
export const syncIssues = (log: OutboxLog, knownServerId: string | null): SyncIssue[] => {
  const foreign = knownServerId === null ? [] : quarantined(log, knownServerId);
  const foreignIds = new Set(foreign.map((e) => e.id));
  const waiting = knownServerId === null ? new Set<string>() : blockedIds(log, knownServerId);
  const own = log.entries
    .filter((e) => !foreignIds.has(e.id))
    .flatMap((e): SyncIssue[] => {
      const kind = ownKind(e, waiting);
      return kind ? [{ entry: e, kind }] : [];
    });
  return [...own, ...foreign.map((e): SyncIssue => ({ entry: e, kind: 'quarantined' }))].sort((a, b) => a.entry.seq - b.entry.seq);
};

/** Everything not yet applied on the server. */
export const pendingCount = (log: OutboxLog): number => log.entries.filter((e) => e.state !== 'done').length;

export interface OutboxService {
  readonly store: UseBoundStore<StoreApi<OutboxUiState>>;
  readonly enqueue: (kind: string, payload: unknown, entityKeys: readonly string[], opts?: EnqueueOptions) => Promise<OutboxEntry>;
  readonly drain: (force?: boolean) => Promise<DrainResult>;
  /** Same-id resend now (pending/sent entries): a forced drain. */
  readonly retry: () => Promise<DrainResult | null>;
  /** conflict/failed/stale -> new command id, same payload; then drains. */
  readonly reissue: (id: string) => Promise<boolean>;
  /** Drop an entry; refusals carry a reason for the UI. Drains after a removal. */
  readonly discardIssue: (id: string) => Promise<DiscardResult>;
  /** `discardIssue` as a boolean, for undo flows. */
  readonly discard: (id: string) => Promise<boolean>;
  readonly reload: () => Promise<void>;
  /** Snapshot writers ack applied-journal records once their file shows them. */
  readonly ackApplied: (ids: readonly string[]) => Promise<void>;
  /** A fresh snapshot of `entityKey` (read at `readMark`) restores coverage the journal cap dropped. */
  readonly clearCoverage: (serverId: string, entityKey: string, readMark: number) => Promise<void>;
}

export interface OutboxServiceDeps {
  readonly drainer: Drainer;
  /** Called after a successful enqueue; the app drains only when reachable. */
  readonly isReachable: () => boolean;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly now: () => number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Ctx {
  readonly deps: OutboxServiceDeps;
  readonly store: UseBoundStore<StoreApi<OutboxUiState>>;
  readonly timer: { armed: boolean };
}

const reload = async (ctx: Ctx): Promise<void> => {
  try {
    ctx.store.setState({ log: await ctx.deps.drainer.getLog(), loadError: null });
  } catch (err) {
    ctx.store.setState({ loadError: `Reading the outbox failed: ${errorText(err)}` });
  }
};

const FALLBACK_RETRY_MS = 30_000;

const runDrain = async (ctx: Ctx, force: boolean): Promise<DrainResult> => {
  const result = await ctx.deps.drainer
    .drain({ force })
    .catch((err: unknown): DrainResult => ({ status: 'backoff', retryAt: new Date(ctx.deps.now() + FALLBACK_RETRY_MS), sent: 0, error: errorText(err) }));
  ctx.store.setState({ lastDrain: result });
  armRetry(ctx, result);
  await reload(ctx);
  return result;
};

/** One pending timer at most: a backoff (or server mismatch) result schedules the next drain at retryAt. */
const armRetry = (ctx: Ctx, result: DrainResult): void => {
  if ((result.status !== 'backoff' && result.status !== 'server_mismatch') || ctx.timer.armed) return;
  ctx.timer.armed = true;
  ctx.deps.setTimer(() => {
    ctx.timer.armed = false;
    void runDrain(ctx, false);
  }, Math.max(0, result.retryAt.getTime() - ctx.deps.now()));
};

const enqueue = async (ctx: Ctx, kind: string, payload: unknown, entityKeys: readonly string[], opts?: EnqueueOptions): Promise<OutboxEntry> => {
  const entry = await ctx.deps.drainer.enqueue({ kind, payload, entityKeys }, opts);
  await reload(ctx);
  if (ctx.deps.isReachable()) void runDrain(ctx, false);
  return entry;
};

/** After a Sync issues action: refresh the list, then drain right away (ignoring backoff). */
const kick = async (ctx: Ctx): Promise<DrainResult | null> => {
  await reload(ctx);
  return ctx.deps.isReachable() ? runDrain(ctx, true) : null;
};

/** The store reflects the change when this resolves; the drain runs on in the background. */
const afterAction = async (ctx: Ctx): Promise<void> => {
  await reload(ctx);
  if (ctx.deps.isReachable()) void runDrain(ctx, true);
};

const reissue = async (ctx: Ctx, id: string): Promise<boolean> => {
  const reissued = await ctx.deps.drainer.reissue(id);
  await afterAction(ctx);
  return reissued;
};

const discardIssue = async (ctx: Ctx, id: string): Promise<DiscardResult> => {
  const result = await ctx.deps.drainer.discard(id);
  await afterAction(ctx);
  return result;
};

export const createOutboxService = (deps: OutboxServiceDeps): OutboxService => {
  const store = create<OutboxUiState>()(() => ({ log: EMPTY_LOG, loadError: null, lastDrain: null }));
  const ctx: Ctx = { deps, store, timer: { armed: false } };
  return {
    store,
    enqueue: (kind, payload, entityKeys, opts) => enqueue(ctx, kind, payload, entityKeys, opts),
    drain: (force = false) => runDrain(ctx, force),
    retry: () => kick(ctx),
    reissue: (id) => reissue(ctx, id),
    discardIssue: (id) => discardIssue(ctx, id),
    discard: async (id) => (await discardIssue(ctx, id)).removed,
    reload: () => reload(ctx),
    ackApplied: async (ids) => {
      if (ids.length === 0) return;
      await ctx.deps.drainer.ackApplied(ids);
      await reload(ctx);
    },
    clearCoverage: async (serverId, entityKey, readMark) => {
      await ctx.deps.drainer.clearCoverage(serverId, entityKey, readMark);
      await reload(ctx);
    },
  };
};
