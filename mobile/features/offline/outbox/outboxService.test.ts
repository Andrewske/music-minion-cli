import { describe, expect, it, vi } from 'vitest';
import { createDrainer, type OutboxStorage } from './drainer';
import { serverMismatchError } from './send';
import { appendEntry, markSent, applyServerResults } from './outbox';
import { createOutboxService, pendingCount, syncIssues } from './outboxService';
import { EMPTY_LOG, type CommandResult, type OutboxCommand, type OutboxLog } from './outboxTypes';

const memoryStorage = (): OutboxStorage & { log: OutboxLog } => {
  const cell = { log: EMPTY_LOG };
  return {
    get log() {
      return cell.log;
    },
    load: async () => cell.log,
    save: async (log) => {
      cell.log = log;
    },
  };
};

const add = (log: OutboxLog, id: string, serverId: string): OutboxLog =>
  appendEntry(log, { kind: 'play.record', payload: {}, entityKeys: [`k:${id}`] }, { id, now: new Date(0), serverId });

describe('syncIssues', () => {
  it('shows unsupported/blocked holds and client-side blocked entries with their reasons', () => {
    let log = ['a', 'b', 'c'].reduce((l, id) => add(l, id, 'srv'), EMPTY_LOG);
    log = appendEntry(log, { kind: 'x', payload: {}, entityKeys: ['k:a'] }, { id: 'e', now: new Date(0), serverId: 'srv' });
    log = applyServerResults(markSent(log, ['a', 'b']), [
      { id: 'a', status: 'conflict' },
      { id: 'b', status: 'unsupported', error: 'unknown command kind' },
    ]);
    const issues = syncIssues(log, 'srv');
    expect(issues.map((i) => [i.entry.id, i.kind])).toEqual([['a', 'conflict'], ['b', 'unsupported'], ['e', 'blocked']]);
    expect(issues[1]?.entry.lastError).toBe('unknown command kind');
  });

  it('lists conflicts, failures and other-server entries; not plain pending ones', () => {
    let log = ['a', 'b', 'c'].reduce((l, id) => add(l, id, 'srv'), EMPTY_LOG);
    log = add(log, 'd', 'old-srv');
    log = applyServerResults(markSent(log, ['a', 'b']), [
      { id: 'a', status: 'conflict', error: 'bucket gone' },
      { id: 'b', status: 'invalid' },
    ]);
    const issues = syncIssues(log, 'srv');
    expect(issues.map((i) => [i.entry.id, i.kind])).toEqual([['a', 'conflict'], ['b', 'failed'], ['d', 'quarantined']]);
    expect(issues[0]?.entry.lastError).toBe('bucket gone');
    expect(pendingCount(log)).toBe(4);
  });
});

const setup = (reachable: boolean, send: (c: readonly OutboxCommand[]) => Promise<readonly CommandResult[]>) => {
  const storage = memoryStorage();
  const drainer = createDrainer({
    storage,
    now: () => new Date(1000),
    getTarget: () => (reachable ? { serverId: 'srv', send } : null),
    getKnownServerId: () => 'srv',
    newId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
    backoffBaseMs: 5000,
  });
  const setTimer = vi.fn();
  const service = createOutboxService({ drainer, isReachable: () => reachable, setTimer, now: () => 1000 });
  return { service, storage, setTimer };
};

const applyAll = async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> => cmds.map((c) => ({ id: c.id, status: 'applied' }));

describe('outbox service', () => {
  it('enqueue while reachable drains right away', async () => {
    const send = vi.fn(applyAll);
    const { service } = setup(true, send);
    await service.enqueue('play.record', { trackId: 1 }, ['track:1']);
    await vi.waitFor(() => expect(service.store.getState().lastDrain).toEqual({ status: 'drained', sent: 1 }));
    expect(send).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(service.store.getState().log.entries).toHaveLength(0));
  });

  it('enqueue while offline only appends', async () => {
    const send = vi.fn(applyAll);
    const { service } = setup(false, send);
    await service.enqueue('play.record', {}, []);
    expect(send).not.toHaveBeenCalled();
    expect(pendingCount(service.store.getState().log)).toBe(1);
  });

  it('a failed send arms one retry timer at the backoff time', async () => {
    const send = vi.fn(async () => Promise.reject(new Error('network')));
    const { service, setTimer } = setup(true, send);
    await service.enqueue('play.record', {}, []);
    await vi.waitFor(() => expect(service.store.getState().lastDrain?.status).toBe('backoff'));
    await service.drain(true);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(setTimer.mock.calls[0]?.[1]).toBe(5000);
  });

  it('reissue sends a new id and drains right away', async () => {
    let conflict = true;
    const send = vi.fn(async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> =>
      cmds.map((c) => ({ id: c.id, status: conflict ? 'conflict' : 'applied' })));
    const { service } = setup(true, send);
    const entry = await service.enqueue('bucket.assign', {}, ['bucket:b']);
    await vi.waitFor(() => expect(service.store.getState().log.entries[0]?.state).toBe('conflict'));
    conflict = false;
    expect(await service.reissue(entry.id)).toBe(true);
    await vi.waitFor(() => expect(service.store.getState().log.entries).toHaveLength(0));
    expect(send.mock.calls.map((c) => c[0][0]?.id)).toEqual(['id1', 'id2']);
  });

  it('discardIssue reports the refusal reason', async () => {
    const { service, storage } = setup(true, () => new Promise(() => undefined));
    const entry = await service.enqueue('bucket.assign', {}, ['bucket:b']);
    await vi.waitFor(() => expect(storage.log.entries[0]?.state).toBe('sent'));
    expect(await service.discardIssue(entry.id)).toMatchObject({ removed: false, reason: expect.stringMatching(/may already be applied/) });
  });

  it('a server mismatch is reported and arms a retry', async () => {
    const send = vi.fn(async (): Promise<CommandResult[]> => { throw serverMismatchError('srv', 'pi-b'); });
    const { service, setTimer } = setup(true, send);
    await service.enqueue('play.record', {}, []);
    await vi.waitFor(() => expect(service.store.getState().lastDrain?.status).toBe('server_mismatch'));
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(service.store.getState().log.entries[0]?.state).toBe('pending');
  });

  it('enqueue passes serverId/id options through', async () => {
    const { service } = setup(false, applyAll);
    const entry = await service.enqueue('play.record', {}, [], { serverId: 'snap', id: 'play-9' });
    expect(entry).toMatchObject({ id: 'play-9', serverId: 'snap' });
    expect(await service.enqueue('play.record', {}, [], { id: 'play-9' })).toEqual(entry);
    expect(service.store.getState().log.entries).toHaveLength(1);
  });

  it('retry and discard update the mirrored log', async () => {
    const send = vi.fn(async (cmds: readonly OutboxCommand[]): Promise<CommandResult[]> => cmds.map((c) => ({ id: c.id, status: 'conflict' })));
    const { service } = setup(true, send);
    const entry = await service.enqueue('bucket.assign', {}, ['bucket:b']);
    await vi.waitFor(() => expect(service.store.getState().log.entries[0]?.state).toBe('conflict'));
    expect(await service.discard(entry.id)).toBe(true);
    expect(service.store.getState().log.entries).toHaveLength(0);
  });
});
