import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@music-minion/shared';
import type { ActiveSessionSummary, TrackName } from '@music-minion/shared';
import { defaultSessionSelection, fetchTrackMeta, refreshSelectedSessions, withLiveSession, type SessionRefreshDeps } from './refreshSessions';
import { EMPTY_ORGANIZER_INDEX, LOOKUP_CHUNK_SIZE, sessionFile } from './sessionSnapshot';
import { bucket, session } from './fixtures';
import { EMPTY_LOG } from '../outbox/outboxTypes';

const active = (id: string, playlist = 'NYE'): ActiveSessionSummary => ({
  id, playlist_id: 7, playlist_name: playlist, name: null, last_opened_at: null, bucket_count: 0, assigned_count: 0,
});

const names = (ids: readonly number[]): TrackName[] => ids.map((id) => ({ id, title: `t${id}`, artist: 'a', library_relpath: `EDM/${id}.mp3` }));

interface Fake extends SessionRefreshDeps {
  files: Map<string, unknown>;
  lookupCalls: number[][];
}

const fake = (sessions: Record<string, unknown>, list: ActiveSessionSummary[]): Fake => {
  const files = new Map<string, unknown>();
  const lookupCalls: number[][] = [];
  return {
    files,
    lookupCalls,
    listActiveSessions: async () => list,
    fetchSession: async (id) => {
      if (!(id in sessions)) throw new Error(`404 ${id}`);
      return sessions[id];
    },
    lookupTracks: async (ids) => {
      lookupCalls.push([...ids]);
      return names(ids);
    },
    writeFile: async (name, value) => { files.set(name, value); },
    deleteFile: async (name) => { files.delete(name); },
    now: () => 5000,
    getOutboxLog: async () => EMPTY_LOG,
    ackApplied: async () => undefined,
    appliedMark: async () => 0,
    clearCoverage: async () => undefined,
    currentServerId: () => 'srv',
  };
};

describe('refreshSelectedSessions', () => {
  it('first run selects the most recently opened active session and stores it', async () => {
    const deps = fake({ s1: session() }, [active('s1'), active('s2')]);
    const out = await refreshSelectedSessions(deps, EMPTY_ORGANIZER_INDEX, 'srv');
    expect(out.index.selection).toEqual(['s1']);
    expect(out.index.meta.s1).toMatchObject({ playlistName: 'NYE', serverId: 'srv', fetchedAt: 5000, status: 'active' });
    const stored = deps.files.get(sessionFile('s1')) as { tracks: Record<string, unknown>; session: unknown };
    expect(Object.keys(stored.tracks).sort()).toEqual(['1', '2', '3', '4']);
    expect(stored.session).toEqual(session());
  });

  it('a failing session keeps its old meta and reports the error', async () => {
    const deps = fake({}, [active('s1')]);
    const old = { sessionId: 's1', playlistId: 7, playlistName: 'Old', name: null, status: 'active' as const, serverId: 'srv', fetchedAt: 1, relpaths: [] };
    const out = await refreshSelectedSessions(deps, { ...EMPTY_ORGANIZER_INDEX, selection: ['s1'], meta: { s1: old } }, 'srv');
    expect(out.errors.s1).toMatch(/404/);
    expect(out.index.meta.s1).toBe(old);
  });

  it('drops a session deleted on the server (404) instead of retrying it forever', async () => {
    const deps: Fake = {
      ...fake({ s2: session({ id: 's2' }) }, [active('s2')]),
      fetchSession: async (id: string): Promise<unknown> => {
        if (id === 's1') throw new ApiError(404, 'Session not found');
        return session({ id: 's2' });
      },
    };
    deps.files.set(sessionFile('s1'), {});
    const ack = vi.spyOn(deps, 'ackApplied');
    const old = { sessionId: 's1', playlistId: 7, playlistName: 'Old', name: null, status: 'active' as const, serverId: 'srv', fetchedAt: 1, relpaths: [] };
    const out = await refreshSelectedSessions(deps, { ...EMPTY_ORGANIZER_INDEX, selection: ['s1', 's2'], meta: { s1: old } }, 'srv');
    expect(out.gone).toEqual(['s1']);
    expect(out.errors).toEqual({});
    expect(out.index.selection).toEqual(['s2']);
    expect(out.index.meta.s1).toBeUndefined();
    expect(deps.files.has(sessionFile('s1'))).toBe(false);
    // Only s2's fetch acks journal records; nothing is dropped for s1.
    expect(ack.mock.calls.flat(2)).toEqual([]);
  });

  it('keeps a session whose fetch fails with anything but 404', async () => {
    const deps: Fake = { ...fake({}, [active('s1')]), fetchSession: async (): Promise<unknown> => { throw new ApiError(500, 'boom'); } };
    const out = await refreshSelectedSessions(deps, { ...EMPTY_ORGANIZER_INDEX, selection: ['s1'] }, 'srv');
    expect(out.gone).toEqual([]);
    expect(out.index.selection).toEqual(['s1']);
    expect(out.errors.s1).toMatch(/boom/);
  });

  it('rejects a response for another session', async () => {
    const deps = fake({ s1: session({ id: 'other' }) }, []);
    const out = await refreshSelectedSessions(deps, { ...EMPTY_ORGANIZER_INDEX, selection: ['s1'] }, 'srv');
    expect(out.errors.s1).toMatch(/unexpected response shape/);
  });

  it('prunes unselected sessions and their files; `only` limits fetches', async () => {
    const deps = fake({ s1: session(), s2: session({ id: 's2' }) }, [active('s1'), active('s2')]);
    deps.files.set(sessionFile('gone'), {});
    const meta = { sessionId: 'gone', playlistId: 1, playlistName: 'x', name: null, status: 'active' as const, serverId: 'srv', fetchedAt: 1, relpaths: [] };
    const fetch = vi.spyOn(deps, 'fetchSession');
    const out = await refreshSelectedSessions(deps, { ...EMPTY_ORGANIZER_INDEX, selection: ['s1', 's2'], meta: { gone: meta } }, 'srv', ['s2']);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(['s2']);
    expect(deps.files.has(sessionFile('gone'))).toBe(false);
    expect(Object.keys(out.index.meta)).toEqual(['s2']);
  });

  it('looks track metadata up in chunks', async () => {
    const many = Array.from({ length: LOOKUP_CHUNK_SIZE + 3 }, (_, i) => i + 1);
    const deps = fake({}, []);
    const out = await fetchTrackMeta(deps, many);
    expect(deps.lookupCalls.map((c) => c.length)).toEqual([LOOKUP_CHUNK_SIZE, 3]);
    expect(out).toHaveLength(many.length);
  });

  it('defaultSessionSelection is empty without sessions', () => {
    expect(defaultSessionSelection([])).toEqual([]);
  });

  it('withLiveSession keeps metadata, swaps the session, restamps', () => {
    const prev = { schemaVersion: 1, sessionId: 's1', playlistId: 7, playlistName: 'NYE', serverId: 'srv', fetchedAt: 1, session: session(), tracks: {} };
    const live = session({ buckets: [bucket('a', [1])], unassigned_track_ids: [2, 3] });
    expect(withLiveSession(prev, live, 9)).toEqual({ ...prev, session: live, fetchedAt: 9 });
  });
});
