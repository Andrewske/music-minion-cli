import { describe, expect, it, vi } from 'vitest';
import type { BucketSession } from '@music-minion/shared';
import { fetchLiveSession, type LiveSessionDeps } from './liveSession';
import { session } from './fixtures';
import { EMPTY_LOG, type OutboxLog } from '../outbox/outboxTypes';
import type { ServerTarget } from '../connectivity/serverTarget';

const A: ServerTarget = { serverId: 'A', baseUrl: 'http://a/api' };

interface Fake extends LiveSessionDeps {
  readonly getSession: ReturnType<typeof vi.fn>;
  readonly createOrResume: ReturnType<typeof vi.fn>;
  readonly state: { target: ServerTarget | null; log: OutboxLog; mark: number };
}

const fake = (status: 'active' | 'applied', getSession?: (id: string) => Promise<BucketSession>): Fake => {
  let t = 10;
  const state = { target: A as ServerTarget | null, log: EMPTY_LOG, mark: 0 };
  const calls = {
    getSession: vi.fn(getSession ?? (async (id: string) => session({ id, status }))),
    createOrResume: vi.fn(async () => session({ id: 'fresh' })),
  };
  return {
    ...calls,
    state,
    getTarget: () => state.target,
    callsFor: vi.fn(() => calls),
    appliedMark: async () => state.mark,
    getOutboxLog: async () => state.log,
    now: () => (t += 5),
  };
};

describe('fetchLiveSession', () => {
  it('refetches an open session with the read-only GET; the window carries the mark and the server', async () => {
    const d = fake('active');
    d.state.mark = 3;
    const out = await fetchLiveSession(d, 's1', 7);
    expect(out.session.id).toBe('s1');
    expect(out.serverId).toBe('A');
    expect(out.window).toEqual({ startedAt: 15, endedAt: 20, appliedMark: 3, serverId: 'A' });
    expect(d.createOrResume).not.toHaveBeenCalled();
    expect(d.callsFor).toHaveBeenCalledWith(A);
  });

  it('falls back to create-or-resume only when the session is no longer active', async () => {
    const d = fake('applied');
    const out = await fetchLiveSession(d, 's1', 7);
    expect(out).toEqual({ session: expect.objectContaining({ id: 'fresh' }), serverId: 'A', window: null });
    expect(d.createOrResume).toHaveBeenCalledWith(7);
  });

  it('refuses to fetch with no validated server', async () => {
    const d = fake('active');
    d.state.target = null;
    await expect(fetchLiveSession(d, 's1', 7)).rejects.toThrow(/no validated server/);
  });

  it('keeps its pinned client when the target changes mid-fetch', async () => {
    const holder: { d: Fake | null } = { d: null };
    const d = fake('active', async (id) => {
      if (holder.d) holder.d.state.target = { serverId: 'B', baseUrl: 'http://b/api' };
      return session({ id });
    });
    holder.d = d;
    const out = await fetchLiveSession(d, 's1', 7);
    expect(out.serverId).toBe('A');
    expect(d.callsFor).toHaveBeenCalledTimes(1);
  });

  it('a response that predates a change already folded in (settled mark) is refetched', async () => {
    const d = fake('active');
    d.state.log = { ...EMPTY_LOG, settledMarks: [{ serverId: 'A', entityKey: 'session:s1', appliedSeq: 2 }], appliedCount: 2 };
    d.getSession.mockImplementationOnce(async (id: string) => {
      d.state.mark = 2; // by the retry, the mark is past the settled change
      return session({ id, unassigned_track_ids: [99] });
    });
    const out = await fetchLiveSession(d, 's1', 7);
    expect(d.getSession).toHaveBeenCalledTimes(2);
    expect(out.session.unassigned_track_ids).toEqual([1, 2, 3]);
    expect(out.window?.appliedMark).toBe(2);
  });
});
