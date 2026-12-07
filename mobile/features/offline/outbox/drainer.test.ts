import { afterEach, describe, expect, it, vi } from 'vitest';
import { backoffDelayMs, createDrainer, type DrainerDeps, type DrainTarget, type OutboxStorage } from './drainer';
import { serverMismatchError } from './send';
import { EMPTY_LOG, STALE_SENT_AFTER_MS, type CommandResult, type OutboxCommand, type OutboxLog } from './outboxTypes';

interface MemoryStorage extends OutboxStorage {
  readonly current: () => OutboxLog;
}

const memoryStorage = (initial: OutboxLog = EMPTY_LOG): MemoryStorage => {
  let log = initial;
  return {
    load: async () => log,
    save: async (next) => {
      log = next;
    },
    current: () => log,
  };
};

const applyAll = async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
  cmds.map((c) => ({ id: c.id, status: 'applied' as const }));

interface Harness {
  readonly deps: DrainerDeps;
  readonly storage: MemoryStorage;
  readonly clock: { ms: number };
  readonly server: { id: string | null };
}

type HarnessOverrides = Partial<DrainerDeps> & { readonly send?: DrainTarget['send'] };

const harness = ({ send = applyAll, ...overrides }: HarnessOverrides = {}): Harness => {
  const storage = memoryStorage();
  const clock = { ms: Date.parse('2026-11-30T12:00:00Z') };
  const server: { id: string | null } = { id: 'srv' };
  let n = 0;
  const deps: DrainerDeps = {
    storage,
    now: () => new Date(clock.ms),
    getTarget: () => (server.id === null ? null : { serverId: server.id, send }),
    getKnownServerId: () => 'srv',
    newId: () => `id-${++n}`,
    backoffBaseMs: 1000,
    backoffMaxMs: 8000,
    ...overrides,
  };
  return { deps, storage, clock, server };
};

const assign = (bucket: string): { kind: string; payload: unknown; entityKeys: string[] } => ({
  kind: 'bucket.assign',
  payload: { bucket },
  entityKeys: [`bucket:${bucket}`],
});

/** Mimics the pi: after a failure, later commands sharing an entity key are `blocked`. */
const fakeServer = (
  cmds: readonly OutboxCommand[],
  statusOf: (c: OutboxCommand) => CommandResult['status'],
): CommandResult[] => {
  const failed = new Set<string>();
  return cmds.map((c) => {
    const blocked = c.entityKeys.some((k) => failed.has(k));
    const status = blocked ? 'blocked' : statusOf(c);
    if (blocked || !['applied', 'duplicate'].includes(status)) c.entityKeys.forEach((k) => failed.add(k));
    return { id: c.id, status };
  });
};

afterEach(() => {
  vi.useRealTimers();
});

describe('createDrainer', () => {
  it('sends pending entries in seq order and compacts them', async () => {
    const send = vi.fn(applyAll);
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    await drainer.enqueue(assign('b'));
    expect(await drainer.drain()).toEqual({ status: 'drained', sent: 2 });
    expect(send.mock.calls[0][0].map((c) => c.id)).toEqual(['id-1', 'id-2']);
    expect(h.storage.current().entries).toEqual([]);
  });

  it('resends the same id after a lost response', async () => {
    const seen: string[][] = [];
    const send = vi
      .fn<DrainTarget['send']>()
      .mockImplementationOnce(async (cmds) => {
        seen.push(cmds.map((c) => c.id));
        throw new Error('socket hang up');
      })
      .mockImplementation(async (cmds) => {
        seen.push(cmds.map((c) => c.id));
        return [{ id: cmds[0].id, status: 'duplicate' }];
      });
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    const first = await drainer.drain();
    expect(first).toMatchObject({ status: 'backoff', error: 'socket hang up' });
    expect(h.storage.current().entries[0]).toMatchObject({ state: 'sent', attempts: 1, lastError: 'socket hang up' });
    expect(await drainer.drain({ force: true })).toEqual({ status: 'drained', sent: 1 });
    expect(seen).toEqual([['id-1'], ['id-1']]);
  });

  it('treats a timeout like a network error', async () => {
    vi.useFakeTimers();
    const h = harness({ send: () => new Promise(() => undefined), timeoutMs: 50 });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    const pending = drainer.drain();
    await vi.advanceTimersByTimeAsync(60);
    expect(await pending).toMatchObject({ status: 'backoff', error: 'outbox send timed out after 50 ms' });
    expect(h.storage.current().entries[0].state).toBe('sent');
  });

  it('lets unrelated entries through when one conflicts', async () => {
    const send = vi.fn(async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
      cmds.map((c) => ({ id: c.id, status: c.id === 'id-1' ? 'conflict' : 'applied' })),
    );
    const h = harness({ send });
    const drainer = createDrainer({ ...h.deps, batchSize: 1 });
    await drainer.enqueue(assign('x'));
    await drainer.enqueue(assign('x'));
    await drainer.enqueue(assign('y'));
    expect(await drainer.drain()).toEqual({ status: 'drained', sent: 2 });
    const sentIds = send.mock.calls.map((call) => call[0].map((c) => c.id));
    expect(sentIds).toEqual([['id-1'], ['id-3']]);
    expect(h.storage.current().entries.map((e) => [e.id, e.state])).toEqual([
      ['id-1', 'conflict'],
      ['id-2', 'pending'],
    ]);
  });

  it('reissue after a conflict sends a new id and unblocks dependents', async () => {
    let conflictOnce = true;
    const send = async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
      fakeServer(cmds, (c) => (conflictOnce && c.id === 'id-1' ? 'conflict' : 'applied'));
    const drainer = createDrainer(harness({ send }).deps);
    await drainer.enqueue(assign('x'));
    await drainer.enqueue(assign('x'));
    await drainer.drain();
    conflictOnce = false;
    expect(await drainer.reissue('id-1')).toBe(true);
    expect((await drainer.getLog()).entries.map((e) => [e.id, e.seq, e.state])).toEqual([
      ['id-3', 1, 'pending'],
      ['id-2', 2, 'pending'],
    ]);
    expect(await drainer.drain()).toEqual({ status: 'drained', sent: 2 });
    expect((await drainer.getLog()).entries).toEqual([]);
  });

  it('never replays entries written against a different server', async () => {
    const send = vi.fn(applyAll);
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    h.server.id = 'new-pi';
    expect(await drainer.drain()).toEqual({ status: 'drained', sent: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(h.storage.current().entries[0].state).toBe('pending');
  });

  it('does nothing while the server is unreachable', async () => {
    const send = vi.fn(applyAll);
    const h = harness({ send });
    h.server.id = null;
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    expect(await drainer.drain()).toEqual({ status: 'offline' });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects enqueue when no server identity is known', async () => {
    const drainer = createDrainer(harness({ getKnownServerId: () => null }).deps);
    await expect(drainer.enqueue(assign('a'))).rejects.toThrow(/no known server identity/);
  });

  it('is single-flight', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn(async (cmds: readonly OutboxCommand[]) => {
      await gate;
      return applyAll(cmds);
    });
    const drainer = createDrainer(harness({ send }).deps);
    await drainer.enqueue(assign('a'));
    const first = drainer.drain();
    const second = drainer.drain();
    expect(second).toBe(first);
    release();
    await first;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps entries appended during a flight', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> => {
      await gate;
      return applyAll(cmds);
    };
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    const flight = drainer.drain();
    await drainer.enqueue(assign('b'));
    release();
    expect(await flight).toEqual({ status: 'drained', sent: 2 });
    expect(h.storage.current()).toMatchObject({ nextSeq: 3, entries: [] });
  });

  it('backs off exponentially and honours the window unless forced', async () => {
    const send = vi.fn(async (): Promise<CommandResult[]> => {
      throw new Error('offline');
    });
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    const t0 = h.clock.ms;
    expect(await drainer.drain()).toMatchObject({ retryAt: new Date(t0 + 1000) });
    expect(await drainer.drain()).toMatchObject({ status: 'backoff', sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    h.clock.ms += 1000;
    expect(await drainer.drain()).toMatchObject({ retryAt: new Date(h.clock.ms + 2000) });
    expect(await drainer.drain({ force: true })).toMatchObject({ retryAt: new Date(h.clock.ms + 4000) });
  });

  it('backs off when the server answers without results', async () => {
    const drainer = createDrainer(harness({ send: async () => [] }).deps);
    await drainer.enqueue(assign('a'));
    expect(await drainer.drain()).toMatchObject({ status: 'backoff' });
  });

  it('sends same-entity entries together and backs off on unsupported', async () => {
    const send = vi.fn(async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
      cmds.map((c) => ({ id: c.id, status: c.kind === 'future.kind' ? 'unsupported' : 'applied' })),
    );
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('x'));
    await drainer.enqueue(assign('x'));
    await drainer.enqueue({ kind: 'future.kind', payload: {}, entityKeys: ['z'] });
    expect(await drainer.drain()).toMatchObject({ status: 'backoff' });
    expect(send.mock.calls[0][0].map((c) => c.entityKeys)).toEqual([['bucket:x'], ['bucket:x'], ['z']]);
    expect(h.storage.current().entries.map((e) => [e.id, e.state])).toEqual([['id-3', 'pending']]);
  });

  it('discard only removes entries that have not left the phone', async () => {
    const h = harness({ send: async () => { throw new Error('down'); } });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    await drainer.enqueue(assign('b'));
    await drainer.drain();
    await drainer.enqueue(assign('c'));
    expect(await drainer.discard('id-1')).toEqual({ removed: false, reason: expect.stringMatching(/may already be applied/) });
    expect(await drainer.discard('id-3')).toEqual({ removed: true });
    expect(h.storage.current().entries.map((e) => e.id)).toEqual(['id-1', 'id-2']);
  });
});

describe('server identity pinning', () => {
  it('pins the target once per run, even if the configured server changes mid-drain', async () => {
    const seen: string[] = [];
    const h = harness();
    const targets: string[] = [];
    let current = 'srv';
    const deps: DrainerDeps = {
      ...h.deps,
      batchSize: 1,
      getTarget: () => {
        targets.push(current);
        const pinned = current;
        return {
          serverId: pinned,
          send: async (cmds) => {
            seen.push(pinned);
            current = 'other'; // URL switched while the run is going
            return applyAll(cmds);
          },
        };
      },
    };
    const drainer = createDrainer(deps);
    await drainer.enqueue(assign('a'));
    await drainer.enqueue(assign('b'));
    expect(await drainer.drain()).toEqual({ status: 'drained', sent: 2 });
    expect(targets).toEqual(['srv']);
    expect(seen).toEqual(['srv', 'srv']);
  });

  it('server mismatch: restores the batch untouched, reports, backs off', async () => {
    const send = vi.fn(async (): Promise<CommandResult[]> => {
      throw serverMismatchError('srv', 'pi-b');
    });
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    const result = await drainer.drain();
    expect(result).toMatchObject({ status: 'server_mismatch', expectedServerId: 'srv', serverId: 'pi-b', sent: 0 });
    const [entry] = h.storage.current().entries;
    expect(entry).toMatchObject({ id: 'id-1', state: 'pending', attempts: 0 });
    expect(entry?.firstSentAt).toBeUndefined();
    expect(entry?.lastError).toMatch(/expected server srv, reached pi-b/);
    expect(await drainer.drain()).toMatchObject({ status: 'backoff', sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('enqueue options', () => {
  it('stamps a caller-supplied serverId and id', async () => {
    const drainer = createDrainer(harness({ getKnownServerId: () => null }).deps);
    const entry = await drainer.enqueue(assign('a'), { serverId: 'snap-srv', id: 'play-1' });
    expect(entry).toMatchObject({ id: 'play-1', serverId: 'snap-srv', seq: 1 });
  });

  it('a repeated append of the same id is a no-op returning the first entry', async () => {
    const h = harness();
    const drainer = createDrainer(h.deps);
    const first = await drainer.enqueue(assign('a'), { id: 'play-1' });
    const again = await drainer.enqueue(assign('changed'), { id: 'play-1' });
    expect(again).toEqual(first);
    expect(h.storage.current()).toMatchObject({ nextSeq: 2, entries: [first] });
  });
});

describe('getLog', () => {
  it('is read-only: never saves', async () => {
    const storage = memoryStorage();
    const save = vi.spyOn(storage, 'save');
    const drainer = createDrainer({ ...harness().deps, storage });
    await drainer.getLog();
    await drainer.getLog();
    expect(save).not.toHaveBeenCalled();
  });
});

describe('receipt horizon', () => {
  it('a sent entry first sent past the horizon turns stale instead of being resent', async () => {
    let fail = true;
    const send = vi.fn(async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> => {
      if (fail) throw new Error('down');
      return applyAll(cmds);
    });
    const h = harness({ send });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('a'));
    await drainer.drain();
    const firstSentAt = h.storage.current().entries[0]?.firstSentAt;
    h.clock.ms += 10 * 24 * 3600_000;
    await drainer.drain({ force: true }); // a later attempt must not reset the clock
    expect(h.storage.current().entries[0]?.firstSentAt).toBe(firstSentAt);
    fail = false;
    h.clock.ms = Date.parse(firstSentAt ?? '') + STALE_SENT_AFTER_MS + 1;
    expect(await drainer.drain({ force: true })).toEqual({ status: 'drained', sent: 0 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.storage.current().entries[0]).toMatchObject({ state: 'stale' });
    expect(await drainer.reissue('id-1')).toBe(true);
    expect(await drainer.drain({ force: true })).toEqual({ status: 'drained', sent: 1 });
    expect(send.mock.calls[2]?.[0].map((c) => c.id)).toEqual(['id-2']);
  });
});

describe('backoffDelayMs', () => {
  it('doubles up to the cap', () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffDelayMs(n, 1000, 8000))).toEqual([1000, 2000, 4000, 8000, 8000]);
  });
});

describe('applied journal (drainer)', () => {
  it('records applied outcomes durably and keeps them until acked', async () => {
    const h = harness();
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('b1'));
    await drainer.drain();
    expect(h.storage.current().entries).toEqual([]);
    expect(h.storage.current().applied?.map((r) => r.id)).toEqual(['id-1']);
    // A "restart": a fresh drainer over the same file still sees the outcome.
    expect((await createDrainer(h.deps).getLog()).applied?.map((r) => r.id)).toEqual(['id-1']);
    await drainer.ackApplied(['id-1']);
    expect(h.storage.current().applied).toEqual([]);
  });

  it('a conflict leaves no applied record', async () => {
    const h = harness({ send: async (cmds) => cmds.map((c) => ({ id: c.id, status: 'conflict' as const })) });
    const drainer = createDrainer(h.deps);
    await drainer.enqueue(assign('b1'));
    await drainer.drain();
    expect(h.storage.current().applied ?? []).toEqual([]);
  });
});

describe('round 3: backoff per server, applied mark, coverage', () => {
  it('a backoff earned on one server does not hold back a newly validated server', async () => {
    const failing = vi.fn(async (): Promise<CommandResult[]> => { throw new Error('down'); });
    const okSend = vi.fn(applyAll);
    const target = { current: { serverId: 'srv', send: failing as DrainTarget['send'] } };
    const h2 = harness({ getTarget: () => target.current, getKnownServerId: () => target.current.serverId });
    const d2 = createDrainer(h2.deps);
    await d2.enqueue(assign('a'));
    expect((await d2.drain()).status).toBe('backoff');
    target.current = { serverId: 'srv-b', send: okSend };
    await d2.enqueue(assign('b'));
    expect(await d2.drain()).toEqual({ status: 'drained', sent: 1 });
    // Coming back to the first server starts fresh too (no stale window from before the switch).
    target.current = { serverId: 'srv', send: failing };
    expect((await d2.drain()).status).toBe('backoff');
  });

  it('appliedMark reads the durable applied counter; clearCoverage persists', async () => {
    const h = harness();
    const drainer = createDrainer(h.deps);
    expect(await drainer.appliedMark()).toBe(0);
    await drainer.enqueue(assign('a'));
    await drainer.drain();
    expect(await drainer.appliedMark()).toBe(1);
    const lost = { ...h.storage.current(), coverageLost: [{ serverId: 'srv', entityKey: 'bucket:a', lostAtMark: 1 }] };
    await h.storage.save(lost);
    await drainer.clearCoverage('srv', 'bucket:a', 1);
    expect(h.storage.current().coverageLost).toEqual([]);
  });
});
