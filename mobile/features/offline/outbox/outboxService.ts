/**
 * The app's outbox front door: wraps the singleton drainer, mirrors its log
 * into a zustand store for the Sync issues UI, and re-runs a drain when the
 * drainer reports a backoff window.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { Drainer, DrainResult } from './drainer';
import { quarantined } from './outbox';
import { EMPTY_LOG, type OutboxEntry, type OutboxLog } from './outboxTypes';

export interface OutboxUiState {
  readonly log: OutboxLog;
  readonly loadError: string | null;
  readonly lastDrain: DrainResult | null;
}

export type SyncIssueKind = 'conflict' | 'failed' | 'quarantined';

export interface SyncIssue {
  readonly entry: OutboxEntry;
  readonly kind: SyncIssueKind;
}

/** Entries the user must look at: conflicts, failures, and entries for another server. */
export const syncIssues = (log: OutboxLog, knownServerId: string | null): SyncIssue[] => {
  const foreign = knownServerId === null ? [] : quarantined(log, knownServerId);
  const foreignIds = new Set(foreign.map((e) => e.id));
  const own = log.entries
    .filter((e) => !foreignIds.has(e.id) && (e.state === 'conflict' || e.state === 'failed'))
    .map((e): SyncIssue => ({ entry: e, kind: e.state === 'conflict' ? 'conflict' : 'failed' }));
  return [...own, ...foreign.map((e): SyncIssue => ({ entry: e, kind: 'quarantined' }))].sort((a, b) => a.entry.seq - b.entry.seq);
};

/** Everything not yet applied on the server. */
export const pendingCount = (log: OutboxLog): number => log.entries.filter((e) => e.state !== 'done').length;

export interface OutboxService {
  readonly store: UseBoundStore<StoreApi<OutboxUiState>>;
  readonly enqueue: (kind: string, payload: unknown, entityKeys: readonly string[]) => Promise<OutboxEntry>;
  readonly drain: (force?: boolean) => Promise<DrainResult>;
  readonly retry: (id: string) => Promise<void>;
  readonly discard: (id: string) => Promise<boolean>;
  readonly reload: () => Promise<void>;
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

/** One pending timer at most: a backoff result schedules the next drain at retryAt. */
const armRetry = (ctx: Ctx, result: DrainResult): void => {
  if (result.status !== 'backoff' || ctx.timer.armed) return;
  ctx.timer.armed = true;
  ctx.deps.setTimer(() => {
    ctx.timer.armed = false;
    void runDrain(ctx, false);
  }, Math.max(0, result.retryAt.getTime() - ctx.deps.now()));
};

const enqueue = async (ctx: Ctx, kind: string, payload: unknown, entityKeys: readonly string[]): Promise<OutboxEntry> => {
  const entry = await ctx.deps.drainer.enqueue({ kind, payload, entityKeys });
  await reload(ctx);
  if (ctx.deps.isReachable()) void runDrain(ctx, false);
  return entry;
};

const retry = async (ctx: Ctx, id: string): Promise<void> => {
  await ctx.deps.drainer.retry(id);
  await reload(ctx);
  if (ctx.deps.isReachable()) void runDrain(ctx, true);
};

const discard = async (ctx: Ctx, id: string): Promise<boolean> => {
  const removed = await ctx.deps.drainer.discard(id);
  await reload(ctx);
  return removed;
};

export const createOutboxService = (deps: OutboxServiceDeps): OutboxService => {
  const store = create<OutboxUiState>()(() => ({ log: EMPTY_LOG, loadError: null, lastDrain: null }));
  const ctx: Ctx = { deps, store, timer: { armed: false } };
  return {
    store,
    enqueue: (kind, payload, entityKeys) => enqueue(ctx, kind, payload, entityKeys),
    drain: (force = false) => runDrain(ctx, force),
    retry: (id) => retry(ctx, id),
    discard: (id) => discard(ctx, id),
    reload: () => reload(ctx),
  };
};
