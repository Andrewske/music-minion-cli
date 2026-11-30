import { afterEach, describe, expect, it, vi } from 'vitest';
import { backoffDelayMs, createDrainer, type DrainerDeps, type OutboxStorage } from './drainer';
import { EMPTY_LOG, type CommandResult, type OutboxCommand, type OutboxLog } from './outboxTypes';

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

const harness = (overrides: Partial<DrainerDeps> = {}): Harness => {
  const storage = memoryStorage();
  const clock = { ms: Date.parse('2026-11-30T12:00:00Z') };
  const server: { id: string | null } = { id: 'srv' };
  let n = 0;
  const deps: DrainerDeps = {
    storage,
    send: applyAll,
    now: () => new Date(clock.ms),
    getServerId: () => server.id,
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
      .fn<DrainerDeps['send']>()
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

  it('retry after a conflict unblocks dependents', async () => {
    let conflictOnce = true;
    const send = async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
      fakeServer(cmds, (c) => (conflictOnce && c.id === 'id-1' ? 'conflict' : 'applied'));
    const drainer = createDrainer(harness({ send }).deps);
    await drainer.enqueue(assign('x'));
    await drainer.enqueue(assign('x'));
    await drainer.drain();
    conflictOnce = false;
    await drainer.retry('id-1');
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
    expect(h.storage.current()).toEqual({ nextSeq: 3, entries: [] });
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
    expect(await drainer.discard('id-1')).toBe(false);
    expect(await drainer.discard('id-3')).toBe(true);
    expect(h.storage.current().entries.map((e) => e.id)).toEqual(['id-1', 'id-2']);
  });
});

describe('backoffDelayMs', () => {
  it('doubles up to the cap', () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffDelayMs(n, 1000, 8000))).toEqual([1000, 2000, 4000, 8000, 8000]);
  });
});
