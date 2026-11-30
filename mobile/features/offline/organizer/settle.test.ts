import { describe, expect, it } from 'vitest';
import type { OutboxLog } from '../outbox/outboxTypes';
import { assign, log } from './fixtures';
import { sessionSyncStatus, settleVerdict, waitForSessionSettled, type SettleDeps } from './settle';

interface Harness {
  readonly deps: SettleDeps;
  readonly emit: (l: OutboxLog) => void;
  readonly fireTimer: () => void;
  readonly kicks: { n: number };
}

const harness = (initial: OutboxLog): Harness => {
  let current = initial;
  const listeners = new Set<(l: OutboxLog) => void>();
  let timer: (() => void) | null = null;
  const kicks = { n: 0 };
  const deps: SettleDeps = {
    getLog: () => current,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    kick: () => { kicks.n += 1; },
    setTimer: (fn) => { timer = fn; return () => { timer = null; }; },
    serverId: 'srv',
  };
  return {
    deps,
    kicks,
    emit: (l) => { current = l; listeners.forEach((fn) => fn(l)); },
    fireTimer: () => timer?.(),
  };
};

describe('sessionSyncStatus', () => {
  it('counts in-flight and stuck entries for the session only', () => {
    const l = log(assign('a', 1), assign('a', 2, 'sent'), assign('a', 3, 'conflict'), assign('a', 4, 'pending', 'other'));
    expect(sessionSyncStatus(l, 's1', 'srv')).toEqual({ pending: 2, conflicts: 1 });
    expect(settleVerdict({ pending: 2, conflicts: 1 }).kind).toBe('stop');
    expect(settleVerdict({ pending: 0, conflicts: 0 }).kind).toBe('ready');
  });
});

describe('waitForSessionSettled', () => {
  it('runs at once when nothing is pending', async () => {
    const h = harness(log(assign('a', 1, 'pending', 'other')));
    await expect(waitForSessionSettled(h.deps, 's1')).resolves.toBeUndefined();
    expect(h.kicks.n).toBe(0);
  });

  it('waits for an in-flight assign to land, kicking the outbox', async () => {
    const h = harness(log(assign('a', 1, 'sent')));
    let done = false;
    const p = waitForSessionSettled(h.deps, 's1').then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(h.kicks.n).toBe(1);
    h.emit(log());
    await p;
    expect(done).toBe(true);
  });

  it('stops with a clear message when the session has a conflict', async () => {
    await expect(waitForSessionSettled(harness(log(assign('a', 1, 'conflict'))).deps, 's1')).rejects.toThrow(/did not sync/);
    const h = harness(log(assign('a', 1, 'sent')));
    const p = waitForSessionSettled(h.deps, 's1');
    h.emit(log(assign('a', 1, 'conflict')));
    await expect(p).rejects.toThrow(/Pending changes/);
  });

  it('gives up after the timeout while still syncing', async () => {
    const h = harness(log(assign('a', 1, 'sent')));
    const p = waitForSessionSettled(h.deps, 's1');
    h.fireTimer();
    await expect(p).rejects.toThrow(/Still syncing 1 change/);
  });
});
