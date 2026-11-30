import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlayerStore } from '@music-minion/shared';
import type { PlayContext, PlayerStore, Track } from '@music-minion/shared';
import type { StoreApi, UseBoundStore } from 'zustand';
import {
  RESUME_CONFLICT_MESSAGE, RESUME_FAILED_MESSAGE, isLocalOrganizerFor, parsePlayResponse, maybeTakeOver, playLocally, playOrganizer, playTracks,
  resumeOnServer, syncOrganizerQueue, watchConnectivity,
} from './controller';
import type { ControllerDeps, PlayRequestBody, PlayResult } from './controller';
import { localNext, localPause, localPlay, seekLocal, startLocal } from './localDriver';
import { createHarness, track, tracks } from './testHarness';
import type { Harness } from './testHarness';
import { parseItemId } from './mediaIds';
import { createWsConnectivity } from './tempAdapters';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

type ServerStore = UseBoundStore<StoreApi<PlayerStore>>;

/** What a 200 from POST /player/play says when the exact track was made current. */
const accepted = (body: PlayRequestBody): PlayResult => ({
  status: 'ok', currentTrackId: body.trackId, positionMs: body.startPositionMs, activeDeviceId: body.targetDeviceId, historyId: 500,
});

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
  post: ReturnType<typeof vi.fn<(body: PlayRequestBody) => Promise<PlayResult>>>;
  cancelled: { count: number; historyIds: number[] };
  connectivity: ReturnType<typeof createWsConnectivity>;
  snapshot: { tracks: readonly Track[] | null; gate: Promise<void> };
  marked: number[];
}

function setup(): Ctx {
  const h = createHarness();
  const server = makeServer();
  const connectivity = createWsConnectivity(0);
  const snapshot: Ctx['snapshot'] = { tracks: null, gate: Promise.resolve() };
  const post = vi.fn(async (body: PlayRequestBody): Promise<PlayResult> => accepted(body));
  const marked: number[] = [];
  const cancelled = { count: 0, historyIds: [] as number[] };
  const deps: ControllerDeps = {
    driver: h.deps,
    server,
    connectivity,
    prepared: { getPreparedPlaylist: async (id) => { await snapshot.gate; return snapshot.tracks ? { id, tracks: snapshot.tracks } : null; } },
    activeMediaId: () => h.rntp.getActiveMediaItem()?.mediaId ?? null,
    postPlay: post,
    markServerLoaded: (id) => { marked.push(id); },
    cancelServerPlay: async (historyId) => { cancelled.count += 1; cancelled.historyIds.push(historyId); },
    handback: { current: null },
  };
  return { h, server, deps, post, connectivity, snapshot, marked, cancelled };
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

const localPauseFor = (c: Ctx): void => localPause(c.h.deps);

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

describe('parsePlayResponse', () => {
  it('reads the 200 and 409 shapes from PR #148', () => {
    const ok = { queue: [], current_track_id: 1, position_ms: 61_000, active_device_id: 'phone-1', history_id: 77 };
    expect(parsePlayResponse(200, ok)).toEqual({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'phone-1', historyId: 77 });
    const conflict = { detail: { error: 'track_not_in_queue', track_id: 1, current_track_id: null, position_ms: 0 } };
    expect(parsePlayResponse(409, conflict)).toEqual({ status: 'conflict', currentTrackId: null, positionMs: 0, activeDeviceId: null, historyId: null });
    expect(parsePlayResponse(500, null)).toEqual({ status: 'failed', message: 'POST /player/play: HTTP 500' });
  });

  it('a 200 without the new fields (old server) is never mistaken for an exact handback', () => {
    expect(parsePlayResponse(200, { queue: [] })).toEqual({ status: 'ok', currentTrackId: null, positionMs: null, activeDeviceId: null, historyId: null });
  });
});

describe('Resume on server', () => {
  async function localPlaying(): Promise<Ctx> {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    await startLocal(c.h.deps, { tracks: tracks(1, 2, 3), startTrackId: 1, shuffle: false, context: { type: 'playlist', playlist_id: 7 } });
    c.h.rntp.positionSec = 61;
    return c;
  }

  /** POST that settles when the test says so. */
  function heldPost(c: Ctx): (result: PlayResult) => void {
    let finish: (result: PlayResult) => void = () => undefined;
    c.post.mockReturnValueOnce(new Promise<PlayResult>((r) => { finish = r; }));
    return (result) => finish(result);
  }

  const state = (c: Ctx): ReturnType<Ctx['h']['deps']['store']['getState']> => c.h.deps.store.getState();

  it('POSTs the exact current track, context and position to this device, then switches owner', async () => {
    const c = await localPlaying();
    expect(await resumeOnServer(c.deps)).toBe(true);
    expect(c.post).toHaveBeenCalledWith({
      trackId: 1, context: { type: 'playlist', playlist_id: 7 }, targetDeviceId: 'phone-1', sourceDeviceId: 'phone-1', startPositionMs: 61_000,
      requireExactTrack: true,
    });
    expect(state(c).ownership).toEqual({ owner: 'server', generation: 2 });
    expect(c.server.getState().currentTrack?.id).toBe(1);
    expect(c.marked).toEqual([1]);
    expect(nativeIds(c)).toEqual([1]); // local items after the current one are gone, current keeps playing
  });

  it('after a takeover, tells the server when and where its own play ended', async () => {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    serverPlaying(c, 20);
    c.server.setState({ currentHistoryId: 314 });
    c.h.clock.now = Date.parse('2026-11-30T08:00:00Z');
    await maybeTakeOver(c.deps);
    c.h.rntp.positionSec = 300;
    expect(await resumeOnServer(c.deps)).toBe(true);
    expect(c.post.mock.calls[0]?.[0]).toMatchObject({
      trackId: 20, startPositionMs: 300_000, requireExactTrack: true,
      previousPlayEndedAtUtc: '2026-11-30T08:00:00.000Z', previousPlayPositionMs: 42_000, previousPlayHistoryId: 314,
    });
    expect(state(c).takeover).toBeNull();
  });

  it('a skip while the POST is pending cancels the handback; local keeps playing the new track', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    await localNext(c.h.deps); // native now plays track 2
    finish({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'phone-1', historyId: 501 });
    expect(await pending).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
    expect(c.h.rntp.getActiveMediaItem()?.mediaId).toBe('L|1|1|2');
    expect(c.marked).toEqual([]);
    expect(c.cancelled.historyIds).toEqual([501]); // the server adopted track 1 on this device: undo exactly that row
  });

  it('a 409 (track not in the server queue) stays local with a short message', async () => {
    const c = await localPlaying();
    c.post.mockResolvedValueOnce({ status: 'conflict', currentTrackId: 456, positionMs: 81_234, activeDeviceId: 'laptop', historyId: 9 });
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
    expect(state(c).error).toBe(RESUME_CONFLICT_MESSAGE);
    expect(c.cancelled.count).toBe(0); // 409 changed nothing on the server
  });

  it('a 200 naming another track or position is not trusted: stays local and undoes the server side', async () => {
    const c = await localPlaying();
    c.post.mockResolvedValueOnce({ status: 'ok', currentTrackId: 2, positionMs: 0, activeDeviceId: 'phone-1', historyId: 600 });
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
    expect(state(c).error).toBe(RESUME_CONFLICT_MESSAGE);
    expect(c.cancelled.count).toBe(0); // not our handback: never pause what the server chose
  });

  it('a failed POST keeps local playback and shows an error', async () => {
    const c = await localPlaying();
    c.post.mockResolvedValueOnce({ status: 'failed', message: 'HTTP 500' });
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
    expect(state(c).error).toBe(RESUME_FAILED_MESSAGE);
  });

  it('refuses without the sync WebSocket (the server could not drive this device)', async () => {
    const c = await localPlaying();
    c.deps = { ...c.deps, connectivity: { ...c.deps.connectivity, isRemoteControlReady: () => false } };
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(c.post).not.toHaveBeenCalled();
  });

  it('a late POST result is dropped when a new local queue started meanwhile', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    await startLocal(c.h.deps, { tracks: tracks(8, 9), startTrackId: 8, shuffle: false, context: null });
    finish({ status: 'failed', message: 'timeout' }); // late failure
    expect(await pending).toBe(false);
    expect(state(c).error).toBeNull();
    expect(state(c).ownership.owner).toBe('local');
  });

  it('a late POST success is dropped too (no surprise handback)', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    await startLocal(c.h.deps, { tracks: tracks(8, 9), startTrackId: 8, shuffle: false, context: null });
    finish({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'phone-1', historyId: 502 });
    expect(await pending).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
  });

  it('two concurrent handbacks POST once and share the outcome', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const first = resumeOnServer(c.deps);
    const second = resumeOnServer(c.deps);
    finish(accepted(c.post.mock.calls[0]?.[0] as PlayRequestBody));
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(c.post).toHaveBeenCalledTimes(1);
    expect(c.cancelled.count).toBe(0);
    expect(await resumeOnServer(c.deps)).toBe(false); // the gate reopens; nothing local left to hand back
  });

  it.each([
    ['pause', (c: Ctx) => { localPauseFor(c); }],
    ['seek', (c: Ctx) => { seekLocal(c.h.deps, 10_000); }],
    ['play', (c: Ctx) => { localPlay(c.h.deps); }],
  ])('a local %s while the POST is out cancels the handback', async (_name, act) => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    act(c);
    finish(accepted(c.post.mock.calls[0]?.[0] as PlayRequestBody));
    expect(await pending).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
    expect(c.cancelled.historyIds).toEqual([500]);
  });

  it('a connectivity change while the POST is out cancels the handback', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    c.connectivity.reportWsStatus('offline');
    await new Promise((r) => setTimeout(r, 0)); // debounce (0 ms here) fires: unreachable
    c.connectivity.reportWsStatus('connected');
    finish(accepted(c.post.mock.calls[0]?.[0] as PlayRequestBody));
    expect(await pending).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
  });

  it('an abandoned handback is not undone when the reply names another device', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    await localNext(c.h.deps);
    finish({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'laptop', historyId: 503 });
    expect(await pending).toBe(false);
    expect(c.cancelled.count).toBe(0);
  });

  it('an abandoned handback without a history id in the reply is not undone (old server)', async () => {
    const c = await localPlaying();
    const finish = heldPost(c);
    const pending = resumeOnServer(c.deps);
    await localNext(c.h.deps);
    finish({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'phone-1', historyId: null });
    expect(await pending).toBe(false);
    expect(c.cancelled.count).toBe(0);
  });

  it('a 200 that makes another device active is not a handback to this phone', async () => {
    const c = await localPlaying();
    c.post.mockResolvedValueOnce({ status: 'ok', currentTrackId: 1, positionMs: 61_000, activeDeviceId: 'laptop', historyId: 504 });
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(state(c).ownership.owner).toBe('local');
  });

  it('refuses to hand back a queue built for another server', async () => {
    const c = await localPlaying();
    c.h.server.id = 'pi-2';
    expect(await resumeOnServer(c.deps)).toBe(false);
    expect(c.post).not.toHaveBeenCalled();
  });

  it('a takeover without a known server history id sends no previousPlay fields', async () => {
    const c = setup();
    c.connectivity.reportWsStatus('connected');
    serverPlaying(c, 20);
    await maybeTakeOver(c.deps);
    expect(await resumeOnServer(c.deps)).toBe(true);
    const body = c.post.mock.calls[0]?.[0];
    expect(body).not.toHaveProperty('previousPlayEndedAtUtc');
    expect(body).not.toHaveProperty('previousPlayHistoryId');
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
