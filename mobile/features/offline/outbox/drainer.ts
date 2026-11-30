import {
  ackApplied,
  appendEntry,
  appliedMark,
  clearCoverage,
  applyServerResults,
  compact,
  discardEntry,
  markSent,
  markStale,
  nextBatch,
  noteSendError,
  reissueEntry,
  restoreClaimed,
  toCommand,
  type DiscardResult,
} from './outbox';
import type {
  CommandResult,
  EnqueueOptions,
  OutboxCommand,
  OutboxCommandInput,
  OutboxEntry,
  OutboxLog,
} from './outboxTypes';
import { isServerMismatchError, type ServerMismatchError } from './send';

/** Persists the whole log (see fileStorage.ts). */
export interface OutboxStorage {
  readonly load: () => Promise<OutboxLog>;
  readonly save: (log: OutboxLog) => Promise<void>;
}

/**
 * The server one drain run talks to, pinned at run start: its validated
 * identity and a `send` bound to the API client that validated it, carrying
 * that identity as `expectedServerId`. A URL change mid-run can't redirect
 * the run's commands: the pi rejects a batch meant for another server.
 */
export interface DrainTarget {
  readonly serverId: string;
  /** POST /api/offline/commands. Rejects on network error, non-2xx, or `ServerMismatchError`. */
  readonly send: (commands: readonly OutboxCommand[]) => Promise<readonly CommandResult[]>;
}

export interface DrainerDeps {
  readonly storage: OutboxStorage;
  readonly now: () => Date;
  /** The reachable server (validated `/health`), or null when offline. Read once per run. */
  readonly getTarget: () => DrainTarget | null;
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
  /** The pi refused the batch: it is not `expectedServerId`. Re-probe; nothing was applied. */
  | {
      readonly status: 'server_mismatch';
      readonly expectedServerId: string;
      readonly serverId: string | null;
      readonly retryAt: Date;
      readonly sent: number;
    }
  | { readonly status: 'backoff'; readonly retryAt: Date; readonly sent: number; readonly error?: string };

export interface Drainer {
  /** Appends; with `opts.id` already in the log, returns that entry unchanged. */
  readonly enqueue: (input: OutboxCommandInput, opts?: EnqueueOptions) => Promise<OutboxEntry>;
  /** Single-flight: concurrent calls share one run. `force` ignores the backoff window. */
  readonly drain: (opts?: { readonly force?: boolean }) => Promise<DrainResult>;
  /** conflict/failed/stale entry -> pending under a new id. False when not reissuable. */
  readonly reissue: (id: string) => Promise<boolean>;
  readonly discard: (id: string) => Promise<DiscardResult>;
  /** Drop applied-journal records a snapshot has incorporated. */
  readonly ackApplied: (ids: readonly string[]) => Promise<void>;
  /** The durable applied counter, read behind pending writes: capture it before a snapshot request. */
  readonly appliedMark: () => Promise<number>;
  /** A snapshot of `entityKey` read at `readMark` replaces records the journal cap dropped. */
  readonly clearCoverage: (serverId: string, entityKey: string, readMark: number) => Promise<void>;
  /** Read-only: never rewrites the file. */
  readonly getLog: () => Promise<OutboxLog>;
}

/** Backoff belongs to the server that failed: a different validated server starts fresh. */
interface BackoffState {
  readonly serverId: string | null;
  readonly failures: number;
  readonly retryAtMs: number;
}

const NO_BACKOFF: BackoffState = { serverId: null, failures: 0, retryAtMs: 0 };

const backoffFor = (state: BackoffState, serverId: string): BackoffState =>
  state.serverId === serverId ? state : { ...NO_BACKOFF, serverId };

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

interface LogAccess {
  /** load -> transform -> save; skips the save when the transform returns the same log. */
  readonly withLog: LogLock;
  /** load only, queued behind pending writes. */
  readonly readLog: () => Promise<OutboxLog>;
}

/** Serializes load -> transform -> save so enqueue never races a drain step. */
const createLogLock = (storage: OutboxStorage): LogAccess => {
  let tail: Promise<unknown> = Promise.resolve();
  const queue = <T>(step: () => Promise<T>): Promise<T> => {
    const run = tail.then(step);
    tail = run.catch(() => undefined);
    return run;
  };
  const withLog: LogLock = (fn) =>
    queue(async () => {
      const current = await storage.load();
      const next = fn(current);
      if (next.log !== current) await storage.save(next.log);
      return next.value;
    });
  return { withLog, readLog: () => queue(() => storage.load()) };
};

type BatchOutcome =
  | { readonly kind: 'empty' }
  | { readonly kind: 'progress'; readonly sent: number }
  | { readonly kind: 'error'; readonly sent: number; readonly error: string }
  | { readonly kind: 'mismatch'; readonly error: ServerMismatchError };

/** Everything a drain step needs. `cell` is the drainer's only mutable state. */
interface Runtime {
  readonly deps: DrainerDeps;
  readonly withLog: LogLock;
  readonly readLog: () => Promise<OutboxLog>;
  readonly batchSize: number;
  readonly timeoutMs: number;
  readonly baseMs: number;
  readonly maxMs: number;
  readonly cell: { backoff: BackoffState; inFlight: Promise<DrainResult> | null };
}

/** Ages out stale `sent` entries, then claims the next batch (returned as it was before the claim). */
const claimBatch = (rt: Runtime, serverId: string): Promise<OutboxEntry[]> =>
  rt.withLog((log) => {
    const now = rt.deps.now();
    const aged = markStale(log, now);
    const batch = nextBatch(aged, serverId, rt.batchSize);
    if (batch.length === 0) return { log: aged, value: batch };
    return { log: markSent(aged, batch.map((e) => e.id), now), value: batch };
  });

/** Results that leave the entry pending: resending now would just loop. */
const RETRY_LATER: ReadonlySet<CommandResult['status']> = new Set(['unsupported', 'blocked']);

/** Applies results and compacts; returns how many in-flight entries settled. */
const recordResults = (rt: Runtime, results: readonly CommandResult[]): Promise<number> =>
  rt.withLog((log) => {
    const sentIds = new Set(log.entries.filter((e) => e.state === 'sent').map((e) => e.id));
    const settled = results.filter((r) => sentIds.has(r.id) && !RETRY_LATER.has(r.status)).length;
    return { log: compact(applyServerResults(log, results), rt.deps.now()), value: settled };
  });

const recordError = async (rt: Runtime, ids: readonly string[], error: string): Promise<BatchOutcome> => {
  await rt.withLog((log) => ({ log: noteSendError(log, ids, error), value: undefined }));
  return { kind: 'error', sent: 0, error };
};

/** The pi wrote nothing: put the batch back as it was and report the mismatch. */
const recordMismatch = async (rt: Runtime, batch: readonly OutboxEntry[], error: ServerMismatchError): Promise<BatchOutcome> => {
  await rt.withLog((log) => ({ log: restoreClaimed(log, batch, error.message), value: undefined }));
  return { kind: 'mismatch', error };
};

const sendBatch = async (rt: Runtime, target: DrainTarget): Promise<BatchOutcome> => {
  const batch = await claimBatch(rt, target.serverId);
  if (batch.length === 0) return { kind: 'empty' };
  try {
    const results = await withTimeout(target.send(batch.map(toCommand)), rt.timeoutMs);
    const settled = await recordResults(rt, results);
    if (settled === 0) return { kind: 'error', sent: 0, error: 'no command in the batch settled (unsupported, blocked or missing results)' };
    return { kind: 'progress', sent: settled };
  } catch (error: unknown) {
    if (isServerMismatchError(error)) return recordMismatch(rt, batch, error);
    return recordError(rt, batch.map((e) => e.id), errorText(error));
  }
};

const bumpBackoff = (rt: Runtime, serverId: string): Date => {
  const failures = backoffFor(rt.cell.backoff, serverId).failures + 1;
  const retryAtMs = rt.deps.now().getTime() + backoffDelayMs(failures, rt.baseMs, rt.maxMs);
  rt.cell.backoff = { serverId, failures, retryAtMs };
  return new Date(retryAtMs);
};

const enterBackoff = (rt: Runtime, serverId: string, sent: number, error: string): DrainResult =>
  ({ status: 'backoff', retryAt: bumpBackoff(rt, serverId), sent, error });

const mismatchResult = (rt: Runtime, serverId: string, sent: number, error: ServerMismatchError): DrainResult => ({
  status: 'server_mismatch',
  expectedServerId: error.expectedServerId,
  serverId: error.actualServerId,
  retryAt: bumpBackoff(rt, serverId),
  sent,
});

/** Send batches until none are ready or one fails (entries stay `sent`; same ids next time). */
const runDrain = async (rt: Runtime, target: DrainTarget): Promise<DrainResult> => {
  let sent = 0;
  for (;;) {
    const outcome = await sendBatch(rt, target);
    if (outcome.kind === 'mismatch') return mismatchResult(rt, target.serverId, sent, outcome.error);
    if (outcome.kind === 'error') return enterBackoff(rt, target.serverId, sent, outcome.error);
    if (outcome.kind === 'empty') break;
    sent += outcome.sent;
  }
  rt.cell.backoff = { ...NO_BACKOFF, serverId: target.serverId };
  return { status: 'drained', sent };
};

const startDrain = (rt: Runtime, force: boolean): Promise<DrainResult> => {
  const target = rt.deps.getTarget();
  if (target === null) return Promise.resolve({ status: 'offline' });
  const { retryAtMs } = backoffFor(rt.cell.backoff, target.serverId);
  if (!force && rt.deps.now().getTime() < retryAtMs) {
    return Promise.resolve({ status: 'backoff', retryAt: new Date(retryAtMs), sent: 0 });
  }
  return runDrain(rt, target);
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

const entryById = (log: OutboxLog, id: string): OutboxEntry => {
  const entry = log.entries.find((e) => e.id === id);
  if (!entry) throw new Error(`outbox.enqueue: entry ${id} missing right after append`);
  return entry;
};

/**
 * Appending is the UI's acknowledgement: no network call is awaited.
 * `opts.serverId` stamps the identity of the data the command came from;
 * `opts.id` makes the append idempotent (an id already logged is a no-op).
 */
const enqueueEntry = (rt: Runtime, input: OutboxCommandInput, opts: EnqueueOptions = {}): Promise<OutboxEntry> => {
  const serverId = opts.serverId ?? rt.deps.getKnownServerId();
  if (serverId === null) return Promise.reject(missingServerError(rt.deps.now()));
  const id = opts.id ?? rt.deps.newId();
  return rt.withLog((log) => {
    const next = appendEntry(log, input, { id, now: rt.deps.now(), serverId });
    return { log: next, value: entryById(next, id) };
  });
};

const createRuntime = (deps: DrainerDeps): Runtime => ({
  deps,
  ...createLogLock(deps.storage),
  batchSize: deps.batchSize ?? 50,
  timeoutMs: deps.timeoutMs ?? 30_000,
  baseMs: deps.backoffBaseMs ?? 2_000,
  maxMs: deps.backoffMaxMs ?? 5 * 60_000,
  cell: { backoff: NO_BACKOFF, inFlight: null },
});

const reissue = (rt: Runtime, id: string): Promise<boolean> =>
  rt.withLog((log) => {
    const out = reissueEntry(log, id, rt.deps.newId());
    return { log: out.log, value: out.reissued };
  });

const discard = (rt: Runtime, id: string): Promise<DiscardResult> =>
  rt.withLog((log) => {
    const out = discardEntry(log, id, rt.deps.getKnownServerId());
    return { log: out.log, value: out.result };
  });

export const createDrainer = (deps: DrainerDeps): Drainer => {
  const rt = createRuntime(deps);
  return {
    enqueue: (input, opts) => enqueueEntry(rt, input, opts),
    drain: (opts) => drainOnce(rt, opts?.force ?? false),
    reissue: (id) => reissue(rt, id),
    discard: (id) => discard(rt, id),
    ackApplied: (ids) => rt.withLog((log) => ({ log: ackApplied(log, ids), value: undefined })),
    getLog: () => rt.readLog(),
    appliedMark: async () => appliedMark(await rt.readLog()),
    clearCoverage: (serverId, entityKey, readMark) =>
      rt.withLog((log) => ({ log: clearCoverage(log, serverId, entityKey, readMark), value: undefined })),
  };
};
