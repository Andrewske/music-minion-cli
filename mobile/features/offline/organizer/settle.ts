/**
 * Online organizer actions that depend on bucket membership (apply, finish,
 * reorder, delete/move bucket, session switches) must not run while this
 * session's assign/unassign commands are still on their way: the server
 * would act on stale membership. They wait (bounded) for the outbox to
 * settle for the session, and stop with a clear message on a conflict.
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
  readonly getLog: () => OutboxLog;
  /** Called with each new log; returns an unsubscribe. */
  readonly subscribe: (listener: (log: OutboxLog) => void) => () => void;
  /** Push the outbox now (a forced drain). */
  readonly kick: () => void;
  readonly setTimer: (fn: () => void, ms: number) => () => void;
  readonly serverId: string | null;
  readonly timeoutMs?: number;
}

/** Resolves once nothing for `sessionId` is in flight; rejects on a conflict or after the timeout. */
export const waitForSessionSettled = (deps: SettleDeps, sessionId: string): Promise<void> => {
  const check = (log: OutboxLog): SettleVerdict => settleVerdict(sessionSyncStatus(log, sessionId, deps.serverId));
  const first = check(deps.getLog());
  if (first.kind === 'ready') return Promise.resolve();
  if (first.kind === 'stop') return Promise.reject(new Error(first.message));
  return new Promise<void>((resolve, reject) => {
    const finish = (err: Error | null): void => { unsubscribe(); cancel(); if (err) reject(err); else resolve(); };
    const unsubscribe = deps.subscribe((log) => {
      const v = check(log);
      if (v.kind !== 'wait') finish(v.kind === 'stop' ? new Error(v.message) : null);
    });
    const cancel = deps.setTimer(() => finish(new Error(timeoutMessage(sessionSyncStatus(deps.getLog(), sessionId, deps.serverId).pending))), deps.timeoutMs ?? SETTLE_TIMEOUT_MS);
    deps.kick();
  });
};
