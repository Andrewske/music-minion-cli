import { describe, expect, it, vi } from 'vitest';
import { fetchLiveSession, type LiveSessionDeps } from './liveSession';
import { session } from './fixtures';

const deps = (status: 'active' | 'applied'): LiveSessionDeps & { createOrResume: ReturnType<typeof vi.fn> } => {
  let t = 10;
  return {
    getSession: vi.fn(async (id: string) => session({ id, status })),
    createOrResume: vi.fn(async () => session({ id: 'fresh' })),
    now: () => (t += 5),
  };
};

describe('fetchLiveSession', () => {
  it('refetches an open session with the read-only GET and records the fetch window', async () => {
    const d = deps('active');
    const out = await fetchLiveSession(d, 's1', 7);
    expect(out.session.id).toBe('s1');
    expect(out.window).toEqual({ startedAt: 15, endedAt: 20 });
    expect(d.createOrResume).not.toHaveBeenCalled();
  });

  it('falls back to create-or-resume only when the session is no longer active', async () => {
    const d = deps('applied');
    const out = await fetchLiveSession(d, 's1', 7);
    expect(out).toEqual({ session: expect.objectContaining({ id: 'fresh' }), window: null });
    expect(d.createOrResume).toHaveBeenCalledWith(7);
  });
});
