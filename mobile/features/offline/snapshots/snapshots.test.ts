import { describe, expect, it, vi } from 'vitest';
import { fetchAllTracks, refreshSelected, type RefreshDeps, type TracksPage } from './refresh';
import { prepareRows } from './prepareRows';
import { createSnapshotStore, type SnapshotStoreDeps } from './snapshotStore';
import type { ServerTarget } from '../connectivity/serverTarget';
import { serverScopedName } from '../storage/serverScope';
import { EMPTY_LOG, type AppliedRecord, type OutboxLog } from '../outbox/outboxTypes';
import {
  EMPTY_INDEX,
  INDEX_FILE,
  comparisonFile,
  defaultSelection,
  onDeviceCount,
  playlistFile,
  toComparisonSnapshot,
  toggleSelection,
  type PlaylistSummary,
  type SnapshotIndex,
  type WireComparisonSnapshot,
} from './snapshots';

const PLAYLISTS: PlaylistSummary[] = [
  { id: 1, name: 'House', pin_order: null },
  { id: 2, name: '2026', pin_order: null },
  { id: 3, name: 'Pinned B', pin_order: 2 },
  { id: 4, name: 'Pinned A', pin_order: 1 },
];

const wireComparison = (id: number): WireComparisonSnapshot => ({
  playlistId: id,
  revision: 'r1',
  generatedAt: '2026-11-30T00:00:00Z',
  tracks: [
    { id: 10, title: 'a', artist: null, libraryRelpath: '2026/a.mp3', rating: 1510, comparisonCount: 2, wins: 1, losses: 1, hasRating: true },
    { id: 11, title: 'b', artist: null, libraryRelpath: null, rating: 1500, comparisonCount: 0, wins: 0, losses: 0, hasRating: false },
  ],
  comparedPairs: [[10, 11]],
});

const page = (name: string, ids: number[], hasMore: boolean): TracksPage => ({
  playlist_name: name,
  tracks: ids.map((id) => ({ id, title: `t${id}`, artist: 'x', library_relpath: `2026/${id}.mp3` })),
  hasMore,
});

const fakeDeps = (overrides: Partial<RefreshDeps> = {}): RefreshDeps & { files: Map<string, unknown> } => {
  const files = new Map<string, unknown>();
  return {
    files,
    listPlaylists: vi.fn(async () => PLAYLISTS),
    fetchTracksPage: vi.fn(async (id: number) => page(`P${id}`, [id * 10], false)),
    fetchComparisonSnapshot: vi.fn(async (id: number) => wireComparison(id)),
    writeFile: vi.fn(async (name: string, v: unknown) => {
      files.set(name, v);
    }),
    deleteFile: vi.fn(async (name: string) => {
      files.delete(name);
    }),
    now: () => 1000,
    getOutboxLog: async () => EMPTY_LOG,
    ackApplied: vi.fn(async () => undefined),
    appliedMark: async () => 0,
    clearCoverage: vi.fn(async () => undefined),
    currentServerId: () => 'srv',
    ...overrides,
  };
};

describe('selection', () => {
  it('defaults to "2026" plus pinned playlists in pin order', () => {
    expect(defaultSelection(PLAYLISTS)).toEqual([2, 4, 3]);
    expect(defaultSelection([])).toEqual([]);
  });

  it('toggles ids in and out', () => {
    expect(toggleSelection([1, 2], 2)).toEqual([1]);
    expect(toggleSelection([1], 2)).toEqual([1, 2]);
  });
});

describe('fetchAllTracks', () => {
  it('pages until hasMore is false', async () => {
    const fetchTracksPage = vi.fn()
      .mockResolvedValueOnce(page('P', [1, 2], true))
      .mockResolvedValueOnce(page('P', [3], false));
    const deps = fakeDeps({ fetchTracksPage });
    const { tracks, name } = await fetchAllTracks(deps, 7);
    expect(name).toBe('P');
    expect(tracks.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(fetchTracksPage).toHaveBeenNthCalledWith(2, 7, 2, 500);
    expect(tracks[0]?.libraryRelpath).toBe('2026/1.mp3');
  });
});

describe('refreshSelected', () => {
  it('uses the default selection first time and writes both files with server_id', async () => {
    const deps = fakeDeps();
    const { index, errors } = await refreshSelected(deps, EMPTY_INDEX, 'srv');
    expect(index.selection).toEqual([2, 4, 3]);
    expect(Object.keys(index.meta).sort()).toEqual(['2', '3', '4']);
    expect(errors).toEqual({});
    expect(deps.files.get(playlistFile(2))).toMatchObject({ playlistId: 2, name: 'P2', serverId: 'srv', fetchedAt: 1000 });
    expect(deps.files.get(comparisonFile(2))).toMatchObject({ playlistId: 2, revision: 'r1', serverId: 'srv', fetchedAt: 1000 });
  });

  it('keeps the old snapshot of a playlist whose fetch fails', async () => {
    const old: SnapshotIndex = {
      ...EMPTY_INDEX,
      selection: [1, 2],
      meta: { '1': { playlistId: 1, name: 'House', serverId: 'srv', fetchedAt: 5, relpaths: [] } },
    };
    const deps = fakeDeps({ fetchComparisonSnapshot: vi.fn(async (id: number) => (id === 1 ? Promise.reject(new Error('HTTP 500')) : wireComparison(id))) });
    const { index, errors } = await refreshSelected(deps, old, 'srv');
    expect(index.meta['1']?.fetchedAt).toBe(5);
    expect(index.meta['2']?.fetchedAt).toBe(1000);
    expect(errors[1]).toBe('HTTP 500');
    expect(deps.files.has(playlistFile(1))).toBe(false);
    expect(deps.listPlaylists).not.toHaveBeenCalled();
  });

  it('rejects a comparison snapshot for the wrong playlist', async () => {
    const deps = fakeDeps({ fetchComparisonSnapshot: vi.fn(async () => wireComparison(99)) });
    const { errors } = await refreshSelected(deps, { ...EMPTY_INDEX, selection: [1] }, 'srv');
    expect(errors[1]).toMatch(/unexpected shape/);
  });

  it('prunes unselected playlists and deletes their files', async () => {
    const deps = fakeDeps();
    const first = await refreshSelected(deps, { ...EMPTY_INDEX, selection: [1, 2] }, 'srv');
    const { index } = await refreshSelected(deps, { ...first.index, selection: [2] }, 'srv');
    expect(Object.keys(index.meta)).toEqual(['2']);
    expect(deps.files.has(playlistFile(1))).toBe(false);
    expect(deps.files.has(comparisonFile(1))).toBe(false);
  });

  it('`only` refreshes just those ids', async () => {
    const deps = fakeDeps();
    await refreshSelected(deps, { ...EMPTY_INDEX, selection: [1, 2] }, 'srv', [2]);
    expect(deps.fetchTracksPage).toHaveBeenCalledTimes(1);
    expect(deps.fetchTracksPage).toHaveBeenCalledWith(2, 0, 500);
  });
});

describe('derived views', () => {
  it('toComparisonSnapshot keeps ratings only for tracks with a row', () => {
    const snap = toComparisonSnapshot(wireComparison(5));
    expect(snap.trackIds).toEqual([10, 11]);
    expect(Object.keys(snap.ratings)).toEqual(['10']);
    expect(snap.ratings[10]).toEqual({ rating: 1510, comparisonCount: 2, wins: 1, losses: 1 });
  });

  it('onDeviceCount counts relpaths the local index resolves', () => {
    const lookup = (r: string | null): string | null => (r === '2026/a.mp3' ? 'content://a' : null);
    expect(onDeviceCount(['2026/a.mp3', null, '2026/b.mp3'], lookup)).toBe(1);
  });

  it('prepareRows puts selected first and keeps prepared playlists missing from the list', () => {
    const index: SnapshotIndex = {
      ...EMPTY_INDEX,
      selection: [9, 1],
      meta: { '9': { playlistId: 9, name: 'Offline only', serverId: 's', fetchedAt: 1, relpaths: [] } },
    };
    const rows = prepareRows(PLAYLISTS.slice(0, 2), index, { 1: 'boom' });
    expect(rows.map((r) => [r.id, r.selected])).toEqual([[1, true], [9, true], [2, false]]);
    expect(rows[0]?.error).toBe('boom');
    expect(rows[1]?.meta?.name).toBe('Offline only');
  });
});

const S = (name: string, serverId = 'srv'): string => serverScopedName(serverId, name);

type Deps = ReturnType<typeof fakeDeps>;
const target = (serverId: string): ServerTarget => ({ serverId, baseUrl: `http://${serverId}/api` });
const storeDeps = (deps: Deps, serverId: string | null, known: string | null = serverId): SnapshotStoreDeps => ({
  ...deps,
  readFile: async (n: string) => deps.files.get(n) ?? null,
  getTarget: () => (serverId === null ? null : target(serverId)),
  readsFor: () => deps,
  getKnownServerId: () => known,
});
const storeWith = (serverId: string | null, deps = fakeDeps()) => ({ deps, store: createSnapshotStore(storeDeps(deps, serverId)) });

describe('snapshot store', () => {
  it('refresh is a no-op offline', async () => {
    const { store, deps } = storeWith(null);
    await store.getState().refresh();
    expect(deps.listPlaylists).not.toHaveBeenCalled();
    expect(store.getState().refreshing).toBe(false);
  });

  it('refresh persists the index; hydrate reads it back', async () => {
    const { store, deps } = storeWith('srv');
    await store.getState().refresh();
    expect(deps.files.get(S(INDEX_FILE))).toMatchObject({ selection: [2, 4, 3] });
    const again = createSnapshotStore(storeDeps(deps, null, 'srv'));
    await again.getState().hydrate();
    expect(again.getState().index.selection).toEqual([2, 4, 3]);
  });

  it('toggle on fetches just that playlist; toggle off prunes it', async () => {
    const { store, deps } = storeWith('srv');
    await store.getState().toggle(1, PLAYLISTS);
    expect(store.getState().index.selection).toEqual([2, 4, 3, 1]);
    expect(deps.fetchTracksPage).toHaveBeenCalledTimes(1);
    expect(Object.keys(store.getState().index.meta)).toEqual(['1']);
    await store.getState().toggle(1, PLAYLISTS);
    expect(store.getState().index.meta).toEqual({});
    expect(deps.files.has(S(playlistFile(1)))).toBe(false);
  });

  it('a refresh requested mid-run is replayed after it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const deps = fakeDeps({ listPlaylists: vi.fn(async () => { await gate; return PLAYLISTS; }) });
    const { store } = storeWith('srv', deps);
    const first = store.getState().refresh();
    await store.getState().refresh();
    release();
    await first;
    expect(deps.listPlaylists).toHaveBeenCalledTimes(1);
    expect(deps.fetchTracksPage).toHaveBeenCalledTimes(6);
  });
});

describe('per-server snapshots', () => {
  it('writes every file under the server it came from', async () => {
    const { store, deps } = storeWith('srv');
    await store.getState().refresh([2]);
    expect(deps.files.get(S(playlistFile(2)))).toMatchObject({ serverId: 'srv' });
    expect(deps.files.get(S(comparisonFile(2)))).toMatchObject({ serverId: 'srv' });
    expect(deps.files.has(playlistFile(2))).toBe(false);
  });

  it("another server never sees the first server's snapshots", async () => {
    const { store, deps } = storeWith('srv');
    await store.getState().refresh();
    const other = createSnapshotStore(storeDeps(deps, null, 'other'));
    await other.getState().hydrate();
    expect(other.getState().serverId).toBe('other');
    expect(other.getState().index).toEqual(EMPTY_INDEX);
    await other.getState().showServer('srv');
    expect(other.getState().index.selection).toEqual([2, 4, 3]);
  });

  it('migrates legacy unscoped files to the server stamped in their meta', async () => {
    const deps = fakeDeps();
    const meta = { playlistId: 2, name: 'P2', serverId: 'old', fetchedAt: 5, relpaths: [] };
    deps.files.set(INDEX_FILE, { ...EMPTY_INDEX, selection: [2], meta: { '2': meta } });
    deps.files.set(playlistFile(2), { playlistId: 2, serverId: 'old', tracks: [] });
    deps.files.set(comparisonFile(2), { playlistId: 2, serverId: 'old' });
    const store = createSnapshotStore(storeDeps(deps, null, 'old'));
    await store.getState().hydrate();
    expect([...deps.files.keys()].sort()).toEqual([S(comparisonFile(2), 'old'), S(INDEX_FILE, 'old'), S(playlistFile(2), 'old')].sort());
    expect(store.getState().index).toEqual({ ...EMPTY_INDEX, selection: [2], meta: { '2': meta } });
  });
});

describe('comparison snapshot freshness', () => {
  const applied = (id: string, firstSent: number, at: number): AppliedRecord => ({
    id, seq: 1, kind: 'comparison.record', payload: {}, entityKeys: ['playlist:2'], serverId: 'srv',
    firstSentAt: new Date(firstSent).toISOString(), appliedAt: new Date(at).toISOString(),
  });
  const withLog = (log: OutboxLog, clock: number[]): Deps => {
    const ticks = [...clock];
    return fakeDeps({ getOutboxLog: async () => log, now: () => ticks.shift() ?? 9999 });
  };

  it('keeps the old comparison file when a vote landed while it was fetched', async () => {
    const deps = withLog({ ...EMPTY_LOG, applied: [applied('v1', 900, 1050)] }, [1000, 1100]);
    deps.files.set(comparisonFile(2), { old: true });
    const { errors } = await refreshSelected(deps, { ...EMPTY_INDEX, selection: [2] }, 'srv');
    expect(deps.files.get(comparisonFile(2))).toEqual({ old: true });
    expect(errors[2]).toMatch(/comparison data kept/);
    expect(deps.ackApplied).not.toHaveBeenCalled();
  });

  it('keeps it while a vote for the playlist is still in flight', async () => {
    const sent = { id: 'e1', seq: 3, kind: 'comparison.record', payload: {}, createdAt: new Date(0).toISOString(), serverId: 'srv',
      schemaVersion: 1, attempts: 1, state: 'sent' as const, entityKeys: ['playlist:2'], firstSentAt: new Date(500).toISOString() };
    const deps = withLog({ ...EMPTY_LOG, entries: [sent] }, [1000, 1100]);
    const { errors } = await refreshSelected(deps, { ...EMPTY_INDEX, selection: [2] }, 'srv');
    expect(deps.files.has(comparisonFile(2))).toBe(false);
    expect(errors[2]).toMatch(/in flight/);
  });

  it('writes and acks votes applied before the fetch started', async () => {
    const deps = withLog({ ...EMPTY_LOG, applied: [applied('v1', 100, 200)] }, [1000, 1100]);
    const { errors } = await refreshSelected(deps, { ...EMPTY_INDEX, selection: [2] }, 'srv');
    expect(errors).toEqual({});
    expect(deps.files.get(comparisonFile(2))).toMatchObject({ fetchedAt: 1100 });
    expect(deps.ackApplied).toHaveBeenCalledWith(['v1']);
  });
});

describe('parseStoredComparison', () => {
  it('returns the snapshot with its server stamp, and refuses an unstamped file', async () => {
    const { parseStoredComparison } = await import('./refresh');
    expect(parseStoredComparison({ ...wireComparison(2), serverId: 'srv' }, 2).serverId).toBe('srv');
    expect(() => parseStoredComparison(wireComparison(2), 2)).toThrow(/server_id/);
  });
});

describe('refresh pinned to one server (round 3)', () => {
  it('a server switch mid-refresh discards the result: nothing written, index untouched', async () => {
    const id = { known: 'srv' as string };
    const deps = fakeDeps({
      // The second page request happens after the user switched to server B.
      fetchTracksPage: vi.fn(async (pid: number) => {
        id.known = 'B';
        return page(`P${pid}`, [pid * 10], false);
      }),
    });
    const readsFor = vi.fn((t: ServerTarget) => { expect(t).toEqual(target('srv')); return deps; });
    const store = createSnapshotStore({ ...storeDeps(deps, 'srv'), getKnownServerId: () => id.known, readsFor });
    await store.getState().refresh();
    expect(readsFor).toHaveBeenCalledTimes(1);
    expect([...deps.files.keys()]).toEqual([]);
    expect(store.getState().index.meta).toEqual({});
    expect(store.getState().lastError).toMatch(/server changed/);
  });

  it('the store switching to another server mid-refresh also discards it', async () => {
    const holder: { store: ReturnType<typeof createSnapshotStore> | null } = { store: null };
    const deps = fakeDeps({
      fetchComparisonSnapshot: vi.fn(async (pid: number) => {
        await holder.store?.getState().showServer('B');
        return wireComparison(pid);
      }),
    });
    const store = createSnapshotStore(storeDeps(deps, 'srv'));
    holder.store = store;
    await store.getState().refresh([2]);
    expect(deps.files.has(S(playlistFile(2)))).toBe(false);
    expect(store.getState().serverId).toBe('B');
    expect(store.getState().lastError).toMatch(/server changed/);
  });

  it('refreshSelected aborts the whole run (no prune, no further writes) once the server changed', async () => {
    let calls = 0;
    const deps = fakeDeps({ currentServerId: () => (calls++ < 2 ? 'srv' : 'B') });
    deps.files.set(playlistFile(9), { keep: true });
    const start: SnapshotIndex = { ...EMPTY_INDEX, selection: [2, 4], meta: { '9': { playlistId: 9, name: 'x', serverId: 'srv', fetchedAt: 1, relpaths: [] } } };
    await expect(refreshSelected(deps, start, 'srv')).rejects.toThrow(/server changed/);
    expect(deps.files.get(playlistFile(9))).toEqual({ keep: true });
    expect(deps.files.has(playlistFile(4))).toBe(false);
  });

  it('captures the applied mark before fetching and clears coverage for the fresh comparison file', async () => {
    const order: string[] = [];
    const deps = fakeDeps({
      appliedMark: async () => { order.push('mark'); return 7; },
      fetchComparisonSnapshot: vi.fn(async (pid: number) => { order.push('fetch'); return wireComparison(pid); }),
    });
    await refreshSelected(deps, { ...EMPTY_INDEX, selection: [2] }, 'srv');
    expect(order).toEqual(['mark', 'fetch']);
    expect(deps.clearCoverage).toHaveBeenCalledWith('srv', 'playlist:2', 7);
  });
});
