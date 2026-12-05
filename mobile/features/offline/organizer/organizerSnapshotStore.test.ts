import { describe, expect, it } from 'vitest';
import { ApiError } from '@music-minion/shared';
import type { ActiveSessionSummary, BucketSession } from '@music-minion/shared';
import { EMPTY_LOG, type OutboxLog } from '../outbox/outboxTypes';
import { ackApplied, appliedMark, clearCoverage } from '../outbox/outbox';
import { serverScopedName } from '../storage/serverScope';
import { createOrganizerSnapshotStore, type OrganizerSnapshotDeps } from './organizerSnapshotStore';
import { ORGANIZER_INDEX_FILE, sessionFile } from './sessionSnapshot';
import { appliedRecord, assign, bucket, session, unassign } from './fixtures';

const active: ActiveSessionSummary[] = [
  { id: 's1', playlist_id: 7, playlist_name: 'NYE', name: null, last_opened_at: null, bucket_count: 2, assigned_count: 1 },
];

const S = (name: string, serverId = 'srv'): string => serverScopedName(serverId, name);

interface Setup {
  readonly deps: OrganizerSnapshotDeps;
  /** Mutable identity: `known` is the validated server, `target` the reachable one. */
  readonly ids: { known: string | null; target: string | null };
  readonly fetched: { session: BucketSession };
  readonly files: Map<string, unknown>;
  readonly outbox: { log: OutboxLog };
  readonly acked: string[];
  readonly clock: { ms: number };
}

const setup = (serverId: string | null = 'srv', known: string | null = serverId, files = new Map<string, unknown>()): Setup => {
  const outbox = { log: EMPTY_LOG };
  const acked: string[] = [];
  const clock = { ms: 100 };
  const fetched = { session: session() };
  const ids = { known, target: serverId };
  const deps: OrganizerSnapshotDeps = {
    getTarget: () => (ids.target === null ? null : { serverId: ids.target, baseUrl: `http://${ids.target}/api` }),
    readsFor: () => ({
      listActiveSessions: async () => active,
      fetchSession: async () => JSON.parse(JSON.stringify(fetched.session)),
      lookupTracks: async (list) => list.map((id) => ({ id, title: `t${id}`, artist: null, library_relpath: null })),
    }),
    readFile: async (name) => (files.has(name) ? JSON.parse(JSON.stringify(files.get(name))) : null),
    writeFile: async (name, value) => { files.set(name, JSON.parse(JSON.stringify(value))); },
    deleteFile: async (name) => { files.delete(name); },
    getKnownServerId: () => ids.known,
    now: () => clock.ms,
    getOutboxLog: async () => outbox.log,
    ackApplied: async (list) => {
      acked.push(...list);
      outbox.log = ackApplied(outbox.log, list);
    },
    appliedMark: async () => appliedMark(outbox.log),
    clearCoverage: async (srv, key, mark) => { outbox.log = clearCoverage(outbox.log, srv, key, mark); },
  };
  return { deps, ids, files, outbox, acked, clock, fetched };
};

type StoredSession = { session: ReturnType<typeof session> };
const stored = (files: Map<string, unknown>, serverId = 'srv'): StoredSession['session'] =>
  (files.get(S(sessionFile('s1'), serverId)) as StoredSession).session;

describe('organizer snapshot store', () => {
  it('toggle on fetches and persists; a fresh store hydrates and loads it', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', []);
    expect(files.has(S(sessionFile('s1')))).toBe(true);
    const again = createOrganizerSnapshotStore(setup(null, 'srv', files).deps);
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
    expect(files.has(S(sessionFile('s1')))).toBe(false);
    const offline = createOrganizerSnapshotStore(setup(null).deps);
    await offline.getState().refresh();
    expect(offline.getState().index.selection).toBeNull();
  });

  it('first toggle starts from the default selection (newest active session)', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', active); // default had s1: toggling turns it off
    expect((files.get(S(ORGANIZER_INDEX_FILE)) as { selection: string[] }).selection).toEqual([]);
  });

  it('a session deleted on the server (404) leaves the selection and stays gone', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().toggle('s1', []);
    const reads = deps.readsFor({ serverId: 'srv', baseUrl: 'http://srv/api' });
    let fetches = 0;
    const gone = { ...deps, readsFor: () => ({ ...reads, fetchSession: async () => { fetches += 1; throw new ApiError(404, 'Session not found'); } }) };
    const after = createOrganizerSnapshotStore(gone);
    await after.getState().refresh();
    expect(after.getState().index.selection).toEqual([]);
    expect(after.getState().errors).toEqual({});
    expect(files.has(S(sessionFile('s1')))).toBe(false);
    expect((files.get(S(ORGANIZER_INDEX_FILE)) as { selection: string[] }).selection).toEqual([]);
    await after.getState().refresh();
    expect(fetches).toBe(1);
  });

  it('saveLive updates a prepared session only', async () => {
    const { deps, files } = setup();
    const store = createOrganizerSnapshotStore(deps);
    await store.getState().saveLive(session({ id: 'other' }), { startedAt: 200, endedAt: 210, serverId: 'srv' });
    expect(files.size).toBe(0);
    await store.getState().toggle('s1', []);
    const live = session({ buckets: [bucket('a', [1]), bucket('b', [4])], unassigned_track_ids: [2, 3] });
    await store.getState().saveLive(live, { startedAt: 200, endedAt: 210, serverId: 'srv' });
    expect(stored(files)).toEqual(live);
    expect(Object.keys((files.get(S(sessionFile('s1'))) as { tracks: object }).tracks)).toHaveLength(4);
  });
});

describe('per-server organizer snapshots', () => {
  it("another server's store never loads the first server's session", async () => {
    const { deps, files } = setup();
    await createOrganizerSnapshotStore(deps).getState().toggle('s1', []);
    const other = createOrganizerSnapshotStore(setup(null, 'other', files).deps);
    await other.getState().hydrate();
    expect(other.getState().index.meta).toEqual({});
    expect(await other.getState().load('s1')).toBeNull();
  });

  it('migrates legacy unscoped files under the server stamped in their meta', async () => {
    const files = new Map<string, unknown>();
    const { deps } = setup('old', 'old', files);
    await createOrganizerSnapshotStore(deps).getState().toggle('s1', []);
    // Recreate the pre-namespacing layout from the scoped files.
    files.set(ORGANIZER_INDEX_FILE, files.get(S(ORGANIZER_INDEX_FILE, 'old')));
    files.set(sessionFile('s1'), files.get(S(sessionFile('s1'), 'old')));
    files.delete(S(ORGANIZER_INDEX_FILE, 'old'));
    files.delete(S(sessionFile('s1'), 'old'));
    const store = createOrganizerSnapshotStore(setup(null, 'old', files).deps);
    await store.getState().hydrate();
    expect([...files.keys()].sort()).toEqual([S(ORGANIZER_INDEX_FILE, 'old'), S(sessionFile('s1'), 'old')].sort());
    expect((await store.getState().load('s1'))?.serverId).toBe('old');
  });
});

describe('applied journal fold', () => {
  it('folds applied records into the prepared file, then acks them', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    const a = assign('a', 1, 'done');
    const u = unassign('b', 4, 'done');
    h.outbox.log = { ...EMPTY_LOG, applied: [appliedRecord(a, 300, 310), appliedRecord(u, 300, 310)] };
    await store.getState().foldApplied();
    expect(stored(h.files).buckets.map((b) => b.track_ids)).toEqual([[1], []]);
    expect(stored(h.files).unassigned_track_ids).toEqual([2, 3, 4]);
    expect(h.acked).toEqual([a.id, u.id]);
  });

  it('a crash before the ack refolds to the same state', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    const rec = appliedRecord(assign('a', 1, 'done'), 300, 310);
    h.outbox.log = { ...EMPTY_LOG, applied: [rec] };
    await store.getState().foldApplied();
    h.outbox.log = { ...EMPTY_LOG, applied: [rec] }; // ack lost
    await store.getState().foldApplied();
    expect(stored(h.files).buckets.map((b) => b.track_ids)).toEqual([[1], [4]]);
  });

  it('a discarded entry (gone from the log, no applied record) is never folded', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    h.outbox.log = { ...EMPTY_LOG, entries: [] };
    await store.getState().foldApplied();
    expect(stored(h.files)).toEqual(session());
  });

  it('a refresh keeps the old file while a write for the session is in flight', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    h.outbox.log = { ...EMPTY_LOG, entries: [{ ...assign('a', 1, 'sent'), firstSentAt: new Date(50).toISOString() }] };
    h.fetched.session = session({ buckets: [bucket('a'), bucket('b')], unassigned_track_ids: [1, 2, 3, 4] });
    await store.getState().refresh();
    expect(stored(h.files)).toEqual(session());
    expect(store.getState().errors.s1).toMatch(/in flight/);
  });

  it('a refresh that predates an applied write folds it in and acks it', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    const rec = appliedRecord(assign('a', 1, 'done'), 500, 510);
    h.outbox.log = { ...EMPTY_LOG, applied: [rec] };
    h.clock.ms = 100; // fetch window [100, 100] ended before the write was sent
    await store.getState().refresh();
    expect(stored(h.files).buckets.map((b) => b.track_ids)).toEqual([[1], [4]]);
    expect(h.acked).toContain(rec.id);
  });

  it('a live copy fetched while a write landed is not saved', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    h.outbox.log = { ...EMPTY_LOG, applied: [appliedRecord(assign('a', 1, 'done'), 195, 205)] };
    await store.getState().saveLive(session({ unassigned_track_ids: [1, 2] }), { startedAt: 200, endedAt: 210, serverId: 'srv' });
    expect(stored(h.files)).toEqual(session());
  });
});

describe('round 3: server pinning and the settled watermark', () => {
  it('a server switch mid-refresh writes nothing and keeps the old file', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    const before = stored(h.files);
    const reads = h.deps.readsFor({ serverId: 'srv', baseUrl: 'x' });
    const switching = createOrganizerSnapshotStore({
      ...h.deps,
      readsFor: () => ({ ...reads, fetchSession: async (id) => { h.ids.known = 'B'; return reads.fetchSession(id); } }),
    });
    await switching.getState().hydrate();
    h.fetched.session = session({ unassigned_track_ids: [9] });
    await switching.getState().refresh();
    expect(stored(h.files)).toEqual(before);
    expect(switching.getState().errors.s1 ?? switching.getState().lastError).toMatch(/server changed/);
  });

  it('a live copy read from another server is never saved into the prepared file', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    await store.getState().saveLive(session({ unassigned_track_ids: [42] }), { startedAt: 200, endedAt: 210, appliedMark: 0, serverId: 'B' });
    expect(stored(h.files)).toEqual(session());
  });

  it('GET-after-ack: a live GET started before an assign applied lands after the fold+ack and is rejected', async () => {
    const h = setup();
    const store = createOrganizerSnapshotStore(h.deps);
    await store.getState().toggle('s1', []);
    // 1. The live GET starts: mark captured, response (old membership) still on its way.
    const getWindow = { startedAt: 200, appliedMark: appliedMark(h.outbox.log), serverId: 'srv' };
    // 2. The assign applies; compaction journals it with the next applied seq; the fold writes it and acks it.
    const rec = { ...appliedRecord(assign('a', 1, 'done'), 190, 205), appliedSeq: 1 };
    h.outbox.log = { ...EMPTY_LOG, applied: [rec], appliedCount: 1 };
    await store.getState().foldApplied();
    expect(h.outbox.log.applied).toEqual([]);
    expect(stored(h.files).buckets[0].track_ids).toEqual([1]);
    // 3. The old GET response arrives: no journal record left, but it predates the settled change.
    await store.getState().saveLive(session(), { ...getWindow, endedAt: 260 });
    expect(stored(h.files).buckets[0].track_ids).toEqual([1]);
    // A GET started after the ack (mark 1) is accepted.
    await store.getState().saveLive(session({ buckets: [bucket('a', [1]), bucket('b', [4, 2])], unassigned_track_ids: [3] }), {
      startedAt: 300, endedAt: 310, appliedMark: 1, serverId: 'srv',
    });
    expect(stored(h.files).buckets[1].track_ids).toEqual([4, 2]);
  });
});
