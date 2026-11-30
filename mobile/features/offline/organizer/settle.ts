/**
 * Online organizer actions that depend on bucket membership (apply, finish,
 * reorder, delete/move bucket, session switches) must not run while this
 * session's assign/unassign commands are still on their way: the server
 * would act on stale membership. They wait (bounded) for the outbox to
 * settle for the session, and stop with a clear message on a conflict.
 *
 * The wait reads the durable outbox file, not the UI mirror (which is
 * published after the append), and runs inside a per-session lock that
 * membership writes also take (`createSessionGate`): an assign can't be half
 * admitted (tapped, not yet on disk) while Finish/Apply checks for pending
 * changes, and can't slip in between the check and the action.
 */
import type { OutboxEntry, OutboxLog } from '../outbox/outboxTypes';

export const SETTLE_TIMEOUT_MS = 15_000;

export interface SessionSyncStatus {
  /** pending/sent: will reach the server. */
  readonly pending: number;
  /** conflict/failed/stale: needs the user (Sync issues). */
  readonly conflicts: number;
}

const forSession = (e: OutboxEntry, sessionId: string, serverId: string | null): boolean =>
  e.entityKeys.includes(`session:${sessionId}`) && (serverId === null || e.serverId === serverId);

export const sessionSyncStatus = (log: OutboxLog, sessionId: string, serverId: string | null): SessionSyncStatus => {
  const mine = log.entries.filter((e) => forSession(e, sessionId, serverId));
  return {
    pending: mine.filter((e) => e.state === 'pending' || e.state === 'sent').length,
    conflicts: mine.filter((e) => e.state === 'conflict' || e.state === 'failed' || e.state === 'stale').length,
  };
};

const plural = (n: number): string => `${n} change${n === 1 ? '' : 's'}`;

export const conflictMessage = (n: number): string =>
  `${plural(n)} to this session did not sync. Resolve ${n === 1 ? 'it' : 'them'} in Pending changes first.`;

export const timeoutMessage = (n: number): string =>
  `Still syncing ${plural(n)} to this session. Try again in a moment.`;

export type SettleVerdict = { readonly kind: 'ready' } | { readonly kind: 'wait' } | { readonly kind: 'stop'; readonly message: string };

export const settleVerdict = (status: SessionSyncStatus): SettleVerdict => {
  if (status.conflicts > 0) return { kind: 'stop', message: conflictMessage(status.conflicts) };
  return status.pending > 0 ? { kind: 'wait' } : { kind: 'ready' };
};

export interface SettleDeps {
  /** The durable outbox file (queued behind pending writes), never the UI mirror. */
  readonly readLog: () => Promise<OutboxLog>;
  /** Called whenever the outbox may have changed; returns an unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Push the outbox now (a forced drain). */
  readonly kick: () => void;
  readonly setTimer: (fn: () => void, ms: number) => () => void;
  readonly serverId: string | null;
  readonly timeoutMs?: number;
}

const statusOf = async (deps: SettleDeps, sessionId: string): Promise<SessionSyncStatus> =>
  sessionSyncStatus(await deps.readLog(), sessionId, deps.serverId);

/** Re-reads the durable log on every change notice until it settles, fails, or times out. */
const watch = (deps: SettleDeps, sessionId: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const cell = { done: false };
    const finish = (err: Error | null): void => {
      if (cell.done) return;
      cell.done = true;
      unsubscribe();
      cancel();
      if (err) reject(err);
      else resolve();
    };
    const recheck = (): void => {
      void statusOf(deps, sessionId).then((status) => {
        const v = settleVerdict(status);
        if (v.kind !== 'wait') finish(v.kind === 'stop' ? new Error(v.message) : null);
      }, (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
    };
    const unsubscribe = deps.subscribe(recheck);
    const onTimeout = (): void => {
      void statusOf(deps, sessionId).then((s) => finish(new Error(timeoutMessage(s.pending))), () => finish(new Error(timeoutMessage(0))));
    };
    const cancel = deps.setTimer(onTimeout, deps.timeoutMs ?? SETTLE_TIMEOUT_MS);
    deps.kick();
    recheck(); // a change between the first read and subscribing is not missed
  });

/** Resolves once nothing for `sessionId` is in flight; rejects on a conflict or after the timeout. */
export const waitForSessionSettled = async (deps: SettleDeps, sessionId: string): Promise<void> => {
  const first = settleVerdict(await statusOf(deps, sessionId));
  if (first.kind === 'ready') return;
  if (first.kind === 'stop') throw new Error(first.message);
  await watch(deps, sessionId);
};

/** One lock per key: calls for the same key run one at a time, in call order. */
export interface KeyedLock {
  readonly run: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

export const createKeyedLock = (): KeyedLock => {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run: <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      const run = (tails.get(key) ?? Promise.resolve()).then(fn);
      const tail = run.catch(() => undefined);
      tails.set(key, tail);
      void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
      return run;
    },
  };
};

export interface SessionGate {
  /** A membership write (outbox append or linked-bucket REST call), admitted under the session's lock. */
  readonly write: <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>;
  /**
   * A membership-dependent action on `sessionId`: under the same lock, wait
   * for the session's outbox entries (durable log) to land, then run `fn`.
   * `onWaiting(true/false)` brackets the wait (status bar "Syncing…").
   */
  readonly settled: <T>(sessionId: string, fn: () => Promise<T>, onWaiting?: (waiting: boolean) => void) => Promise<T>;
}

/** `deps()` is read per call so the known server id is current. */
export const createSessionGate = (deps: () => SettleDeps): SessionGate => {
  const lock = createKeyedLock();
  return {
    write: (sessionId, fn) => lock.run(sessionId, fn),
    settled: (sessionId, fn, onWaiting) =>
      lock.run(sessionId, async () => {
        onWaiting?.(true);
        try {
          await waitForSessionSettled(deps(), sessionId);
        } finally {
          onWaiting?.(false);
        }
        return fn();
      }),
  };
};
