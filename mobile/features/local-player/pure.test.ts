import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlayerStore } from '@music-minion/shared';
import { VIEW, canTransferDevice, pickTransport, pickView, serverTransport, showResumeOnServer } from './facade';
import type { TransportActions } from './facade';
import { INITIAL_LOCAL_STATE } from './localPlayerStore';
import type { LocalPlayerState } from './localPlayerStore';
import { encodeLocalId, parseItemId } from './mediaIds';
import { followNative, planTopUp, windowEntries, entryId } from './nativeWindow';
import { applyIfCurrent, switchOwner, INITIAL_OWNERSHIP } from './ownership';
import { INITIAL_SESSION, observeItem, observePlaying, observeStop, drainRecords, adoptItem, toPayload } from './recorderSession';
import { parsePlayer, parsePosition, restorePosition, serializePlayer, serializePosition } from './persistence';
import { createWsConnectivity } from './tempAdapters';
import { track, tracks } from './testHarness';
import type { LocalQueue } from '../offline/local-queue/localQueue';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

const queue = (ids: number[], index: number, repeat: LocalQueue['repeat'] = 'off'): LocalQueue =>
  ({ tracks: tracks(...ids), index, repeat, shuffled: false, ended: false });

const server = {
  currentTrack: track(1), isPlaying: false, queue: tracks(1, 2), queueIndex: 0, shuffleEnabled: true,
  playbackError: 'server error', isThisDeviceActive: false,
} as unknown as PlayerStore;
const local: LocalPlayerState = { ...INITIAL_LOCAL_STATE, queue: queue([7, 8, 9], 1), isPlaying: true, error: null };

describe('facade', () => {
  it('maps every field from the owner', () => {
    expect(pickView(VIEW.track, 'server', server, local)?.id).toBe(1);
    expect(pickView(VIEW.track, 'local', server, local)?.id).toBe(8);
    expect(pickView(VIEW.isPlaying, 'local', server, local)).toBe(true);
    expect(pickView(VIEW.queue, 'local', server, local).map((t) => t.id)).toEqual([7, 8, 9]);
    expect(pickView(VIEW.queueIndex, 'local', server, local)).toBe(1);
    expect(pickView(VIEW.shuffle, 'server', server, local)).toBe(true);
    expect(pickView(VIEW.error, 'local', server, local)).toBeNull();
    expect(pickView(VIEW.isThisDeviceActive, 'local', server, local)).toBe(true);
    expect(pickView(VIEW.isThisDeviceActive, 'server', server, local)).toBe(false);
  });

  it('selectors return stable references (no re-render loops)', () => {
    expect(VIEW.queue.local(local)).toBe(VIEW.queue.local(local));
    expect(VIEW.track.local(local)).toBe(VIEW.track.local(local));
  });

  it('hides device transfer in local mode; resume shows only local + reachable', () => {
    expect(canTransferDevice('local')).toBe(false);
    expect(canTransferDevice('server')).toBe(true);
    expect(showResumeOnServer('local', true)).toBe(true);
    expect(showResumeOnServer('local', false)).toBe(false);
    expect(showResumeOnServer('server', true)).toBe(false);
  });

  it('routes transport to the owner', () => {
    const next = vi.fn(async () => undefined);
    const s = serverTransport({ ...server, next } as unknown as PlayerStore);
    const l: TransportActions = { ...s, next: vi.fn() };
    pickTransport('server', s, l).next();
    expect(next).toHaveBeenCalledTimes(1);
    pickTransport('local', s, l).next();
    expect(l.next).toHaveBeenCalledTimes(1);
  });
});

describe('ownership', () => {
  it('bumps the generation on every switch and fences stale work', () => {
    const a = switchOwner(INITIAL_OWNERSHIP, 'local');
    const b = switchOwner(a, 'local');
    expect([a.generation, b.generation]).toEqual([1, 2]);
    const apply = vi.fn();
    expect(applyIfCurrent(() => b, a.generation, apply)).toBe(false);
    expect(applyIfCurrent(() => b, b.generation, apply)).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

describe('media ids', () => {
  it('round-trips local ids and keeps server ids plain', () => {
    expect(parseItemId(encodeLocalId({ generation: 3, index: 4, trackId: 5 }))).toEqual({ kind: 'local', generation: 3, index: 4, trackId: 5 });
    expect(parseItemId('42')).toEqual({ kind: 'server', trackId: 42 });
    expect(parseItemId('L|x|1|2').kind).toBe('unknown');
    expect(parseItemId(undefined).kind).toBe('unknown');
  });
});

describe('native window', () => {
  it('current + next two, wrapping only with repeat-all', () => {
    expect(windowEntries(queue([1, 2, 3, 4], 3)).map((e) => e.track.id)).toEqual([4]);
    expect(windowEntries(queue([1, 2, 3, 4], 3, 'all')).map((e) => e.track.id)).toEqual([4, 1, 2]);
  });

  it('plans only the missing items and trims played ones', () => {
    const q = queue([1, 2, 3, 4], 1);
    const ids = [0, 1, 2].map((i) => entryId(1, { index: i, track: track(i + 1) }));
    const plan = planTopUp(q, 1, ids, 1);
    expect(plan.removeAfter).toBeNull();
    expect(plan.add.map((e) => e.track.id)).toEqual([4]);
    expect(plan.trimBefore).toBe(1);
  });

  it('replaces stale items after the active one', () => {
    const q = queue([1, 2, 3], 0);
    const plan = planTopUp(q, 2, ['L|2|0|1', 'L|1|1|2'], 0);
    expect(plan.removeAfter).toEqual([1, 2]);
    expect(plan.add.map((e) => e.track.id)).toEqual([2, 3]);
  });

  it('follows only current-generation items that match their slot', () => {
    const q = queue([1, 2, 3], 0);
    expect(followNative(q, 1, 'L|1|2|3')?.index).toBe(2);
    expect(followNative(q, 1, 'L|0|2|3')).toBeNull();
    expect(followNative(q, 1, 'L|1|2|9')).toBeNull();
    expect(followNative(q, 1, '3')).toBeNull();
  });
});

describe('recorder session', () => {
  const ctx = (at: number, playing = true) => ({ at, reason: 'completed' as const, playing, newId: () => `p${at}` });
  const info = { trackId: 1, sourceType: 'local_file', playlistId: null };

  it('a paused-loaded item starts recording when it starts playing', () => {
    let s = observeItem(INITIAL_SESSION, { itemId: 'a', info }, ctx(0, false));
    expect(s.recorder.active).toBeNull();
    s = observePlaying(s, true, 1000, () => 'p');
    s = observeStop(s, 31_000, 'stop');
    const { records } = drainRecords(s);
    expect(records).toHaveLength(1);
    expect(toPayload(records[0] as never)).toMatchObject({ trackId: 1, listenedMs: 30_000, endReason: 'stop' });
  });

  it('an adopted (server-started) item is never recorded', () => {
    let s = adoptItem(INITIAL_SESSION, '20', 0);
    s = observePlaying(s, false, 10, () => 'x');
    s = observePlaying(s, true, 20, () => 'x');
    s = observeItem(s, { itemId: 'L|1|1|30', info: { ...info, trackId: 30 } }, ctx(100));
    expect(drainRecords(s).records).toHaveLength(0);
    expect(s.recorder.active?.trackId).toBe(30);
  });

  it('payload drops a non-positive playlist id', () => {
    const r = { id: 'x', trackId: 1, startedAtUtc: 'a', endedAtUtc: 'b', listenedMs: 1, endReason: 'skip' as const, sourceType: 's', playlistId: 0 };
    expect(toPayload(r).playlistId).toBeNull();
  });
});

describe('persistence parsing', () => {
  it('round-trips the player file and rejects garbage', () => {
    const p = { owner: 'local' as const, queue: queue([1, 2], 1), context: { type: 'playlist' as const, playlist_id: 3 } };
    expect(parsePlayer(serializePlayer(p))).toEqual(p);
    expect(parsePlayer('{"version":1')).toBeNull();
    expect(parsePlayer(null)).toBeNull();
  });

  it('applies a position only to the same slot', () => {
    const q = queue([1, 2, 3], 0);
    const pos = parsePosition(serializePosition({ trackId: 2, index: 1, positionMs: 5000, savedAt: 1 }));
    expect(restorePosition(q, pos)).toEqual({ queue: { ...q, index: 1 }, positionMs: 5000 });
    expect(restorePosition(q, { trackId: 9, index: 1, positionMs: 5000, savedAt: 1 }).positionMs).toBe(0);
  });
});

describe('temporary WS connectivity adapter', () => {
  afterEach(() => vi.useRealTimers());

  it('reports unreachable only after the WS stays down past the debounce', () => {
    vi.useFakeTimers();
    const c = createWsConnectivity(10_000);
    const seen: boolean[] = [];
    c.subscribe((r) => seen.push(r));
    c.reportWsStatus('connected');
    c.reportWsStatus('connecting');
    vi.advanceTimersByTime(5_000);
    c.reportWsStatus('connected'); // blip: no takeover
    c.reportWsStatus('offline');
    vi.advanceTimersByTime(10_000);
    expect(seen).toEqual([true, false]);
    expect(c.isApiReachable()).toBe(false);
  });
});
