import { describe, expect, it } from 'vitest';
import type { OutboxLog } from '../outbox/outboxTypes';
import { assign, log } from './fixtures';
import { createSessionGate, sessionSyncStatus, settleVerdict, waitForSessionSettled, type SettleDeps } from './settle';

interface Harness {
  readonly deps: SettleDeps;
  readonly emit: (l: OutboxLog) => void;
  readonly fireTimer: () => void;
  readonly kicks: { n: number };
}

/** `current` is the durable outbox file; listeners only hear that something changed. */
const harness = (initial: OutboxLog): Harness => {
  let current = initial;
  const listeners = new Set<() => void>();
  let timer: (() => void) | null = null;
  const kicks = { n: 0 };
  const deps: SettleDeps = {
    readLog: async () => current,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    kick: () => { kicks.n += 1; },
    setTimer: (fn) => { timer = fn; return () => { timer = null; }; },
    serverId: 'srv',
  };
  return {
    deps,
    kicks,
    emit: (l) => { current = l; listeners.forEach((fn) => fn()); },
    fireTimer: () => timer?.(),
  };
};

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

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
    await tick();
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
    await tick();
    h.emit(log(assign('a', 1, 'conflict')));
    await expect(p).rejects.toThrow(/Pending changes/);
  });

  it('gives up after the timeout while still syncing', async () => {
    const h = harness(log(assign('a', 1, 'sent')));
    const p = waitForSessionSettled(h.deps, 's1');
    await tick();
    h.fireTimer();
    await expect(p).rejects.toThrow(/Still syncing 1 change/);
  });
});

describe('session gate (round 3)', () => {
  /** A durable outbox whose append resolves only when the test says so. */
  const slowOutbox = (h: Harness, current: { log: OutboxLog }) => {
    let finishAppend: () => void = () => undefined;
    const append = (): Promise<void> => new Promise<void>((resolve) => {
      finishAppend = () => { h.emit(log(...current.log.entries, assign('a', 1))); current.log = log(...current.log.entries, assign('a', 1)); resolve(); };
    });
    return { append, finishAppend: () => finishAppend() };
  };

  it('Finish cannot run between an assign starting and its durable append (no false "0 pending")', async () => {
    const h = harness(log());
    const gate = createSessionGate(() => h.deps);
    const current = { log: log() };
    const outbox = slowOutbox(h, current);
    const order: string[] = [];
    const write = gate.write('s1', async () => { await outbox.append(); order.push('assign appended'); });
    const finish = gate.settled('s1', async () => { order.push('finish'); });
    await tick();
    expect(order).toEqual([]); // finish waits for the assign's admission to complete
    outbox.finishAppend();
    await write;
    await tick();
    expect(order).toEqual(['assign appended']); // now finish waits for the entry to drain
    expect(h.kicks.n).toBe(1);
    h.emit(log());
    await finish;
    expect(order).toEqual(['assign appended', 'finish']);
  });

  it('an assign tapped while Finish is settling waits until Finish is done', async () => {
    const h = harness(log(assign('a', 1, 'sent')));
    const gate = createSessionGate(() => h.deps);
    const order: string[] = [];
    const finish = gate.settled('s1', async () => { order.push('finish'); });
    await tick();
    const write = gate.write('s1', async () => { order.push('assign'); });
    await tick();
    expect(order).toEqual([]);
    h.emit(log());
    await Promise.all([finish, write]);
    expect(order).toEqual(['finish', 'assign']);
  });

  it('gates per session: another session is not blocked, and the target session is the one settled', async () => {
    const h = harness(log(assign('a', 1, 'sent', 's1')));
    const gate = createSessionGate(() => h.deps);
    const order: string[] = [];
    const s1 = gate.settled('s1', async () => { order.push('s1'); });
    await gate.settled('s2', async () => { order.push('s2'); });
    expect(order).toEqual(['s2']);
    h.emit(log());
    await s1;
    expect(order).toEqual(['s2', 's1']);
  });

  it('a failed settle releases the lock (later writes still run) and reports the reason', async () => {
    const h = harness(log(assign('a', 1, 'conflict')));
    const gate = createSessionGate(() => h.deps);
    await expect(gate.settled('s1', async () => 'never')).rejects.toThrow(/did not sync/);
    await expect(gate.write('s1', async () => 'ok')).resolves.toBe('ok');
  });

  it('reports waiting while it settles', async () => {
    const h = harness(log(assign('a', 1, 'sent')));
    const gate = createSessionGate(() => h.deps);
    const seen: boolean[] = [];
    const p = gate.settled('s1', async () => undefined, (w) => seen.push(w));
    await tick();
    h.emit(log());
    await p;
    expect(seen).toEqual([true, false]);
  });
});
