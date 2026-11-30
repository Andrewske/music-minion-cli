import { describe, expect, it } from 'vitest';
import type { ActiveSessionSummary } from '@music-minion/shared';
import { createOrganizerSnapshotStore, type OrganizerSnapshotDeps } from './organizerSnapshotStore';
import { pendingOps } from './projection';
import { ORGANIZER_INDEX_FILE, sessionFile } from './sessionSnapshot';
import { assign, bucket, log, session, unassign } from './fixtures';

const active: ActiveSessionSummary[] = [
  { id: 's1', playlist_id: 7, playlist_name: 'NYE', name: null, last_opened_at: null, bucket_count: 2, assigned_count: 1 },
];

const setup = (serverId: string | null = 'srv'): { deps: OrganizerSnapshotDeps; files: Map<string, unknown> } => {
  const files = new Map<string, unknown>();
  const deps: OrganizerSnapshotDeps = {
    listActiveSessions: async () => active,
    fetchSession: async () => JSON.parse(JSON.stringify(session())),
    lookupTracks: async (ids) => ids.map((id) => ({ id, title: `t${id}`, artist: null, library_relpath: null })),
    readFile: async (name) => (files.has(name) ? JSON.parse(JSON.stringify(files.get(name))) : null),
    writeFile: async (name, value) => { files.set(name, JSON.parse(JSON.stringify(value))); },
    deleteFile: async (name) => { files.delete(name); },
    getServerId: () => serverId,
    now: () => 100,
  };
  return { deps, files };
};

describe('organizer snapshot store', () => {
  it('toggle on fetches and persists; a fresh store hydrates and loads it', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', []);
    expect(files.has(sessionFile('s1'))).toBe(true);
    const again = createOrganizerSnapshotStore(deps);
    await again.getState().hydrate();
    expect(again.getState().index.selection).toEqual(['s1']);
    expect((await again.getState().load('s1'))?.session).toEqual(session());
    expect(await again.getState().load('nope')).toBeNull();
  });

  it('toggle off removes the file; refresh offline is a no-op', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', []);
    await store.getState().toggle('s1', []);
    expect(files.has(sessionFile('s1'))).toBe(false);
    const offline = createOrganizerSnapshotStore(setup(null).deps);
    await offline.getState().refresh();
    expect(offline.getState().index.selection).toBeNull();
  });

  it('first toggle starts from the default selection (newest active session)', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', active); // default had s1: toggling turns it off
    expect((files.get(ORGANIZER_INDEX_FILE) as { selection: string[] }).selection).toEqual([]);
  });

  it('saveLive updates a prepared session only', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().saveLive(session({ id: 'other' }));
    expect(files.size).toBe(0);
    await store.getState().toggle('s1', []);
    const live = session({ buckets: [bucket('a', [1]), bucket('b', [4])], unassigned_track_ids: [2, 3] });
    await store.getState().saveLive(live);
    expect((files.get(sessionFile('s1')) as { session: unknown }).session).toEqual(live);
    expect(Object.keys((files.get(sessionFile('s1')) as { tracks: object }).tracks)).toHaveLength(4);
  });

  it('foldSettled applies settled ops to the prepared file', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', []);
    await store.getState().foldSettled(pendingOps(log(assign('a', 1), unassign('b', 4), assign('a', 9, 'pending', 'x')), null));
    const stored = (files.get(sessionFile('s1')) as { session: ReturnType<typeof session> }).session;
    expect(stored.buckets.map((b) => b.track_ids)).toEqual([[1], []]);
    expect(stored.unassigned_track_ids).toEqual([2, 3, 4]);
  });
});
