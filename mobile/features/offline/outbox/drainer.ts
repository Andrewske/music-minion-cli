import {
  appendEntry,
  applyServerResults,
  compact,
  discardEntry,
  markSent,
  nextBatch,
  noteSendError,
  retryEntry,
  toCommand,
} from './outbox';
import type {
  CommandResult,
  OutboxCommand,
  OutboxCommandInput,
  OutboxEntry,
  OutboxLog,
} from './outboxTypes';

/** Persists the whole log. A file-backed adapter (JSON lines + fsync) comes later. */
export interface OutboxStorage {
  readonly load: () => Promise<OutboxLog>;
  readonly save: (log: OutboxLog) => Promise<void>;
}

export interface DrainerDeps {
  readonly storage: OutboxStorage;
  /** POST /api/offline/commands. Rejects on network error or non-2xx. */
  readonly send: (commands: readonly OutboxCommand[]) => Promise<readonly CommandResult[]>;
  readonly now: () => Date;
  /** Identity of the server reachable right now (validated `/health`), or null. Gates draining. */
  readonly getServerId: () => string | null;
  /** Identity new entries are written against: the server the prepared snapshots came from. */
  readonly getKnownServerId: () => string | null;
  readonly newId: () => string;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
}

export type DrainResult =
  | { readonly status: 'drained'; readonly sent: number }
  | { readonly status: 'offline' }
  | { readonly status: 'backoff'; readonly retryAt: Date; readonly sent: number; readonly error?: string };

export interface Drainer {
  readonly enqueue: (input: OutboxCommandInput) => Promise<OutboxEntry>;
  /** Single-flight: concurrent calls share one run. `force` ignores the backoff window. */
  readonly drain: (opts?: { readonly force?: boolean }) => Promise<DrainResult>;
  readonly retry: (id: string) => Promise<void>;
  readonly discard: (id: string) => Promise<boolean>;
  readonly getLog: () => Promise<OutboxLog>;
}

interface BackoffState {
  readonly failures: number;
  readonly retryAtMs: number;
}

const NO_BACKOFF: BackoffState = { failures: 0, retryAtMs: 0 };

export const backoffDelayMs = (failures: number, baseMs: number, maxMs: number): number =>
  Math.min(maxMs, baseMs * 2 ** Math.max(0, failures - 1));

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`outbox send timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type LogLock = <T>(fn: (log: OutboxLog) => { log: OutboxLog; value: T }) => Promise<T>;

/** Serializes load -> transform -> save so enqueue never races a drain step. */
const createLogLock = (storage: OutboxStorage): LogLock => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: (log: OutboxLog) => { log: OutboxLog; value: T }): Promise<T> => {
    const run = tail.then(async () => {
      const next = fn(await storage.load());
      await storage.save(next.log);
      return next.value;
    });
    tail = run.catch(() => undefined);
    return run;
  };
};

type BatchOutcome =
  | { readonly kind: 'empty' }
  | { readonly kind: 'progress'; readonly sent: number }
  | { readonly kind: 'error'; readonly sent: number; readonly error: string };

/** Everything a drain step needs. `cell` is the drainer's only mutable state. */
interface Runtime {
  readonly deps: DrainerDeps;
  readonly withLog: LogLock;
  readonly batchSize: number;
  readonly timeoutMs: number;
  readonly baseMs: number;
  readonly maxMs: number;
  readonly cell: { backoff: BackoffState; inFlight: Promise<DrainResult> | null };
}

const claimBatch = (rt: Runtime, serverId: string): Promise<OutboxEntry[]> =>
  rt.withLog((log) => {
    const batch = nextBatch(log, serverId, rt.batchSize);
    return { log: markSent(log, batch.map((e) => e.id)), value: batch };
  });

/** Results that leave the entry pending: resending now would just loop. */
const RETRY_LATER: ReadonlySet<CommandResult['status']> = new Set(['unsupported', 'blocked']);

/** Applies results and compacts; returns how many in-flight entries settled. */
const recordResults = (rt: Runtime, results: readonly CommandResult[]): Promise<number> =>
  rt.withLog((log) => {
    const sentIds = new Set(log.entries.filter((e) => e.state === 'sent').map((e) => e.id));
    const settled = results.filter((r) => sentIds.has(r.id) && !RETRY_LATER.has(r.status)).length;
    return { log: compact(applyServerResults(log, results)), value: settled };
  });

const recordError = async (rt: Runtime, ids: readonly string[], error: string): Promise<BatchOutcome> => {
  await rt.withLog((log) => ({ log: noteSendError(log, ids, error), value: undefined }));
  return { kind: 'error', sent: 0, error };
};

const sendBatch = async (rt: Runtime, serverId: string): Promise<BatchOutcome> => {
  const batch = await claimBatch(rt, serverId);
  if (batch.length === 0) return { kind: 'empty' };
  const ids = batch.map((e) => e.id);
  try {
    const results = await withTimeout(rt.deps.send(batch.map(toCommand)), rt.timeoutMs);
    const settled = await recordResults(rt, results);
    if (settled === 0) return { kind: 'error', sent: 0, error: 'no command in the batch settled (unsupported, blocked or missing results)' };
    return { kind: 'progress', sent: settled };
  } catch (error: unknown) {
    return recordError(rt, ids, errorText(error));
  }
};

const enterBackoff = (rt: Runtime, sent: number, error: string): DrainResult => {
  const failures = rt.cell.backoff.failures + 1;
  const retryAtMs = rt.deps.now().getTime() + backoffDelayMs(failures, rt.baseMs, rt.maxMs);
  rt.cell.backoff = { failures, retryAtMs };
  return { status: 'backoff', retryAt: new Date(retryAtMs), sent, error };
};

/** Send batches until none are ready or one fails (entries stay `sent`; same ids next time). */
const runDrain = async (rt: Runtime, serverId: string): Promise<DrainResult> => {
  let sent = 0;
  for (;;) {
    const outcome = await sendBatch(rt, serverId);
    if (outcome.kind === 'error') return enterBackoff(rt, sent, outcome.error);
    if (outcome.kind === 'empty') break;
    sent += outcome.sent;
  }
  rt.cell.backoff = NO_BACKOFF;
  return { status: 'drained', sent };
};

const startDrain = (rt: Runtime, force: boolean): Promise<DrainResult> => {
  const serverId = rt.deps.getServerId();
  if (serverId === null) return Promise.resolve({ status: 'offline' });
  const { retryAtMs } = rt.cell.backoff;
  if (!force && rt.deps.now().getTime() < retryAtMs) {
    return Promise.resolve({ status: 'backoff', retryAt: new Date(retryAtMs), sent: 0 });
  }
  return runDrain(rt, serverId);
};

/** Single-flight: a call during a run gets that run's promise. */
const drainOnce = (rt: Runtime, force: boolean): Promise<DrainResult> => {
  if (rt.cell.inFlight) return rt.cell.inFlight;
  const current = startDrain(rt, force).finally(() => {
    rt.cell.inFlight = null;
  });
  rt.cell.inFlight = current;
  return current;
};

const missingServerError = (now: Date): Error =>
  new Error(
    `outbox.enqueue at ${now.toISOString()}: no known server identity; ` +
      'prepare offline data while connected so the server_id is recorded',
  );

/** Appending is the UI's acknowledgement: no network call is awaited. */
const enqueueEntry = (rt: Runtime, input: OutboxCommandInput): Promise<OutboxEntry> => {
  const serverId = rt.deps.getKnownServerId();
  if (serverId === null) return Promise.reject(missingServerError(rt.deps.now()));
  return rt.withLog((log) => {
    const next = appendEntry(log, input, { id: rt.deps.newId(), now: rt.deps.now(), serverId });
    return { log: next, value: next.entries[next.entries.length - 1] };
  });
};

const createRuntime = (deps: DrainerDeps): Runtime => ({
  deps,
  withLog: createLogLock(deps.storage),
  batchSize: deps.batchSize ?? 50,
  timeoutMs: deps.timeoutMs ?? 30_000,
  baseMs: deps.backoffBaseMs ?? 2_000,
  maxMs: deps.backoffMaxMs ?? 5 * 60_000,
  cell: { backoff: NO_BACKOFF, inFlight: null },
});

export const createDrainer = (deps: DrainerDeps): Drainer => {
  const rt = createRuntime(deps);
  return {
    enqueue: (input) => enqueueEntry(rt, input),
    drain: (opts) => drainOnce(rt, opts?.force ?? false),
    retry: (id) => rt.withLog((log) => ({ log: retryEntry(log, id), value: undefined })),
    discard: (id) =>
      rt.withLog((log) => {
        const result = discardEntry(log, id);
        return { log: result.log, value: result.removed };
      }),
    getLog: () => rt.withLog((log) => ({ log, value: log })),
  };
};
