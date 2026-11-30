import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlayerStore } from '@music-minion/shared';
import type { PlayContext, PlayerStore, Track } from '@music-minion/shared';
import type { StoreApi, UseBoundStore } from 'zustand';
import {
  isLocalOrganizerFor, maybeTakeOver, playLocally, playOrganizer, playTracks, resumeOnServer, syncOrganizerQueue,
  watchConnectivity,
} from './controller';
import type { ControllerDeps, PlayRequestBody } from './controller';
import { startLocal } from './localDriver';
import { createHarness, track, tracks } from './testHarness';
import type { Harness } from './testHarness';
import { parseItemId } from './mediaIds';
import { createWsConnectivity } from './tempAdapters';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

type ServerStore = UseBoundStore<StoreApi<PlayerStore>>;

const makeServer = (): ServerStore =>
  createPlayerStore({
    storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    apiBase: 'http://pi/api',
    getDeviceName: () => 'phone',
    generateDeviceId: () => 'phone-1',
  });

interface Ctx {
  h: Harness;
  server: ServerStore;
  deps: ControllerDeps;
  post: ReturnType<typeof vi.fn>;
  connectivity: ReturnType<typeof createWsConnectivity>;
  snapshot: { tracks: readonly Track[] | null; gate: Promise<void> };
  marked: number[];
}

function setup(): Ctx {
  const h = createHarness();
  const server = makeServer();
  const connectivity = createWsConnectivity(0);
  const snapshot: Ctx['snapshot'] = { tracks: null, gate: Promise.resolve() };
  const post = vi.fn(async (_body: PlayRequestBody) => true);
  const marked: number[] = [];
  const deps: ControllerDeps = {
    driver: h.deps,
    server,
    connectivity,
    prepared: { getPreparedPlaylist: async (id) => { await snapshot.gate; return snapshot.tracks ? { id, tracks: snapshot.tracks } : null; } },
    activeMediaId: () => h.rntp.getActiveMediaItem()?.mediaId ?? null,
    postPlay: post,
    markServerLoaded: (id) => { marked.push(id); },
  };
  return { h, server, deps, post, connectivity, snapshot, marked };
}

/** The phone is the active server device, RNTP playing `activeId` at 42 s. */
function serverPlaying(c: Ctx, activeId: number, storeTrack: Track = track(activeId)): void {
  c.server.setState({
    currentTrack: storeTrack, queue: tracks(10, 20, 30, 40), queueIndex: 1, isThisDeviceActive: true,
    activeDeviceId: 'phone-1', isPlaying: true, currentContext: { type: 'playlist', playlist_id: 7 },
  });
  c.h.rntp.queue = [{ mediaId: String(activeId), url: `content://lib/${activeId}` }];
  c.h.rntp.playing = true;
  c.h.rntp.positionSec = 42;
}

const nativeIds = (c: Ctx): number[] =>
  c.h.rntp.queue.map((i) => parseItemId(i.mediaId)).map((p) => (p.kind === 'unknown' ? -1 : p.trackId));

describe('takeover when the API goes away', () => {
  let c: Ctx;
  beforeEach(() => { c = setup(); });

  it('anchors on what RNTP plays, not the (optimistically advanced) store', async () => {
    serverPlaying(c, 20, track(30)); // store already advanced to 30, audio still on 20
    c.server.setState({ queueIndex: 2 });
    expect(await maybeTakeOver(c.deps)).toBe(true);
    const s = c.h.deps.store.getState();
    expect(s.queue.tracks[s.queue.index]?.id).toBe(20);
    expect(nativeIds(c)).toEqual([20, 30, 40]);
    expect(c.h.rntp.positionSec).toBe(42);
  });

  it('extends the server queue from the prepared playlist snapshot', async () => {
    serverPlaying(c, 20);
    c.server.setState({ shuffleEnabled: false });
    c.snapshot.tracks = tracks(10, 20, 30, 40, 50, 60);
    await maybeTakeOver(c.deps);
    expect(c.h.deps.store.getState().queue.tracks.map((t) => t.id)).toEqual([10, 20, 30, 40, 50, 60]);
  });

  it('is triggered by reachability dropping, and never by coming back', async () => {
    serverPlaying(c, 20);
    watchConnectivity(c.deps);
    c.connectivity.reportWsStatus('connected');
    expect(c.h.deps.store.getState().ownership.owner).toBe('server');
    c.connectivity.reportWsStatus('offline');
    await vi.waitFor(() => expect(c.h.deps.store.getState().ownership.owner).toBe('local'));
    c.connectivity.reportWsStatus('connected');
    await Promise.resolve();
    expect(c.h.deps.store.getState().ownership.owner).toBe('local');
  });

  it('does nothing when another device is playing', async () => {
    serverPlaying(c, 20);
    c.server.setState({ isThisDeviceActive: false, activeDeviceId: 'laptop' });
    expect(await maybeTakeOver(c.deps)).toBe(false);
  });

  it('is dropped if ownership changed while the snapshot loaded', async () => {
    serverPlaying(c, 20);
    let open: () => void = () => undefined;
    c.snapshot.gate = new Promise((r) => { open = r; });
    const pending = maybeTakeOver(c.deps);
    await startLocal(c.h.deps, { tracks: tracks(1, 2), startTrackId: 1, shuffle: false, context: null });
    open();
    expect(await pending).toBe(false);
    expect(c.h.deps.store.getState().queue.tracks.map((t) => t.id)).toEqual([1, 2]);
  });
});

describe('starting playback', () => {
  it('offline: starts the local player from the visible tracks', async () => {
    const c = setup();
    const play = vi.spyOn(c.server.getState(), 'play');
    await playTracks(c.deps, track(2), { type: 'track', start_index: 1 }, tracks(1, 2, 3));
    expect(play).not.toHaveBeenCalled();
    const s = c.h.deps.store.getState();
    expect(s.ownership.owner).toBe('local');
    expect(s.queue.tracks[s.queue.index]?.id).toBe(2);
  });

  it('offline with a prepared playlist: queues the whole snapshot', async () => {
    const c = setup();
    c.snapshot.tracks = tracks(1, 2, 3, 4);
    await playTracks(c.deps, track(3), { type: 'playlist', playlist_id: 7, shuffle: false }, tracks(3));
    expect(c.h.deps.store.getState().queue.tracks.map((t) => t.id)).toEqual([1, 2, 3, 4]);
  });

  it('online: goes to the server', async () => {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    const play = vi.fn(async () => undefined);
    c.server.setState({ play });
    await playTracks(c.deps, track(2), { type: 'track' }, tracks(1, 2));
    expect(play).toHaveBeenCalledTimes(1);
    expect(c.h.deps.store.getState().ownership.owner).toBe('server');
  });
});

describe('playLocally (comparison A/B)', () => {
  const pairContext: PlayContext = { type: 'comparison', track_ids: [5, 6], shuffle: false };

  it('uses the local player even while the server is reachable', async () => {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    const play = vi.fn(async () => undefined);
    c.server.setState({ play });
    await playLocally(c.deps, track(6), pairContext, tracks(5, 6));
    expect(play).not.toHaveBeenCalled();
    const s = c.h.deps.store.getState();
    expect(s.ownership.owner).toBe('local');
    expect(s.queue.tracks.map((t) => t.id)).toEqual([5, 6]);
    expect(s.queue.tracks[s.queue.index]?.id).toBe(6);
    expect(s.context).toEqual(pairContext);
  });

  it('keeps pair order (never shuffles) and adds a start track missing from the list', async () => {
    const c = setup();
    c.server.setState({ shuffleEnabled: true });
    await playLocally(c.deps, track(9), pairContext, tracks(5, 6));
    const s = c.h.deps.store.getState();
    expect(s.queue.tracks.map((t) => t.id)).toEqual([9, 5, 6]);
    expect(s.queue.tracks[s.queue.index]?.id).toBe(9);
  });
});

describe('Resume on server', () => {
  async function localPlaying(): Promise<Ctx> {
    const c = setup();
    await startLocal(c.h.deps, { tracks: tracks(1, 2, 3), startTrackId: 1, shuffle: false, context: { type: 'playlist', playlist_id: 7 } });
    c.h.rntp.positionSec = 61;
    return c;
  }

  it('POSTs the current track, context and position to this device, then switches owner', async () => {
    const c = await localPlaying();
    expect(await resumeOnServer(c.deps)).toBe(true);
    expect(c.post).toHaveBeenCalledWith({
      trackId: 1, context: { type: 'playlist', playlist_id: 7 }, targetDeviceId: 'phone-1', sourceDeviceId: 'phone-1', startPositionMs: 61_000,
    });
    expect(c.h.deps.store.getState().ownership).toEqual({ owner: 'server', generation: 2 });
    expect(c.server.getState().currentTrack?.id).toBe(1);
    expect(c.marked).toEqual([1]);
    expect(nativeIds(c)).toEqual([1]); // local items after the current one are gone, current keeps playing
  });

  it('a failed POST keeps local playback and shows an error', async () => {
    const c = await localPlaying();
    c.post.mockResolvedValueOnce(false);
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(c.h.deps.store.getState().ownership.owner).toBe('local');
    expect(c.h.deps.store.getState().error).not.toBeNull();
  });

  it('a late POST result is dropped when a new local queue started meanwhile', async () => {
    const c = await localPlaying();
    let finish: (ok: boolean) => void = () => undefined;
    c.post.mockReturnValueOnce(new Promise<boolean>((r) => { finish = r; }));
    const pending = resumeOnServer(c.deps);
    await startLocal(c.h.deps, { tracks: tracks(8, 9), startTrackId: 8, shuffle: false, context: null });
    finish(false); // late failure
    expect(await pending).toBe(false);
    expect(c.h.deps.store.getState().error).toBeNull();
    expect(c.h.deps.store.getState().ownership.owner).toBe('local');
  });

  it('a late POST success is dropped too (no surprise handback)', async () => {
    const c = await localPlaying();
    let finish: (ok: boolean) => void = () => undefined;
    c.post.mockReturnValueOnce(new Promise<boolean>((r) => { finish = r; }));
    const pending = resumeOnServer(c.deps);
    await startLocal(c.h.deps, { tracks: tracks(8, 9), startTrackId: 8, shuffle: false, context: null });
    finish(true);
    expect(await pending).toBe(false);
    expect(c.h.deps.store.getState().ownership.owner).toBe('local');
  });
});

describe('organizer playback', () => {
  const input = (pool: Track[], startTrackId: number | null = null): Parameters<typeof playOrganizer>[1] =>
    ({ sessionId: 's1', playlistId: 7, pool, startTrackId });

  it('offline: plays the on-device pool locally under an organizer context', async () => {
    const c = setup();
    expect(await playOrganizer(c.deps, input(tracks(1, 2, 3), 2))).toBe(true);
    const s = c.h.deps.store.getState();
    expect(s.ownership.owner).toBe('local');
    expect(s.queue.tracks[s.queue.index]?.id).toBe(2);
    expect(s.queue.tracks.map((t) => t.id).sort()).toEqual([1, 2, 3]);
    expect(s.context).toEqual({ type: 'organizer', session_id: 's1', playlist_id: 7, shuffle: true });
    expect(isLocalOrganizerFor(c.deps, 's1')).toBe(true);
    expect(isLocalOrganizerFor(c.deps, 's2')).toBe(false);
  });

  it('online: the server organizer loop plays it', async () => {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    const play = vi.fn(async () => undefined);
    c.server.setState({ play });
    await playOrganizer(c.deps, input(tracks(5, 6)));
    expect(play).toHaveBeenCalledWith(track(5), { type: 'organizer', session_id: 's1', playlist_id: 7, shuffle: true });
    expect(c.h.deps.store.getState().ownership.owner).toBe('server');
  });

  it('an empty pool plays nothing', async () => {
    const c = setup();
    expect(await playOrganizer(c.deps, input([]))).toBe(false);
    expect(c.h.deps.store.getState().ownership.owner).toBe('server');
  });

  it('assignments reshape what comes next, never the current track', async () => {
    const c = setup();
    await playOrganizer(c.deps, input(tracks(1, 2, 3, 4), 1));
    const current = (): number | undefined => {
      const s = c.h.deps.store.getState();
      return s.queue.tracks[s.queue.index]?.id;
    };
    // 1 plays; 1 and 3 get assigned, 9 gets unassigned.
    expect(syncOrganizerQueue(c.deps, 's1', tracks(2, 4, 9))).toBe(true);
    const s = c.h.deps.store.getState();
    expect(current()).toBe(1);
    expect(s.queue.tracks.slice(s.queue.index + 1).map((t) => t.id).sort()).toEqual([2, 4, 9]);
    expect(c.h.rntp.queue.map((i) => parseItemId(i.mediaId ?? null)).filter((p) => p.kind === 'local').length).toBeGreaterThan(0);
  });

  it('does not touch a local queue that is not this session', async () => {
    const c = setup();
    await playTracks(c.deps, track(1), { type: 'track' }, tracks(1, 2));
    expect(syncOrganizerQueue(c.deps, 's1', tracks(7))).toBe(false);
    expect(c.h.deps.store.getState().queue.tracks.map((t) => t.id)).toEqual([1, 2]);
  });
});
