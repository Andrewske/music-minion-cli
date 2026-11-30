import { describe, expect, it, vi } from 'vitest';
import { organizerCommand, writeMembership, writeRoute } from './writes';
import { LINKED_OFFLINE_REASON, OFFLINE_REASON } from './gating';
import { bucket, session } from './fixtures';

const deps = (reachable: boolean): Parameters<typeof writeMembership>[0] & { enqueue: ReturnType<typeof vi.fn>; direct: ReturnType<typeof vi.fn> } => ({
  enqueue: vi.fn(async () => undefined),
  direct: vi.fn(async () => undefined),
  isReachable: () => reachable,
  serverId: 'snap-srv',
});

describe('organizer write path', () => {
  it('builds the command with session + bucket entity keys', () => {
    expect(organizerCommand('bucket.assign', 's1', 'a', 3)).toEqual({
      kind: 'bucket.assign',
      payload: { sessionId: 's1', bucketId: 'a', trackId: 3 },
      entityKeys: ['session:s1', 'bucket:a'],
    });
  });

  it.each([true, false])('unlinked buckets always go through the outbox (reachable=%s)', async (reachable) => {
    const d = deps(reachable);
    await expect(writeMembership(d, 'assign', session(), bucket('a'), 2)).resolves.toBe('outbox');
    await expect(writeMembership(d, 'unassign', session(), bucket('b', [4]), 4)).resolves.toBe('outbox');
    expect(d.enqueue.mock.calls).toEqual([
      ['bucket.assign', { sessionId: 's1', bucketId: 'a', trackId: 2 }, ['session:s1', 'bucket:a'], { serverId: 'snap-srv' }],
      ['bucket.unassign', { sessionId: 's1', bucketId: 'b', trackId: 4 }, ['session:s1', 'bucket:b'], { serverId: 'snap-srv' }],
    ]);
    expect(d.direct).not.toHaveBeenCalled();
  });

  it('linked buckets use the direct call online', async () => {
    const d = deps(true);
    await expect(writeMembership(d, 'assign', session(), bucket('l', [], 12), 2)).resolves.toBe('direct');
    expect(d.direct).toHaveBeenCalledWith('bucket.assign', 'l', 2);
    expect(d.enqueue).not.toHaveBeenCalled();
  });

  it('linked buckets are refused offline; nothing is written', async () => {
    const d = deps(false);
    await expect(writeMembership(d, 'assign', session(), bucket('l', [], 12), 2)).rejects.toThrow(LINKED_OFFLINE_REASON);
    expect(d.enqueue).not.toHaveBeenCalled();
    expect(d.direct).not.toHaveBeenCalled();
  });

  it('writeRoute reports the gate reason', () => {
    expect(writeRoute(bucket('a'), 'assign', false, session())).toBe('outbox');
    expect(writeRoute(bucket('a'), 'assign', false, session({ status: 'applied' }))).toEqual({ blocked: expect.any(String) });
    expect(OFFLINE_REASON).toMatch(/server/);
  });
});
