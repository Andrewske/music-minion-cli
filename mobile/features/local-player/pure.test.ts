import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlayerStore } from '@music-minion/shared';
import { VIEW, canTransferDevice, pickTransport, pickView, serverTransport, showResumeOnServer } from './facade';
import type { TransportActions } from './facade';
import { INITIAL_LOCAL_STATE } from './localPlayerStore';
import type { LocalPlayerState } from './localPlayerStore';
import { encodeLocalId, parseItemId } from './mediaIds';
import { followNative, planTopUp, windowEntries, entryId } from './nativeWindow';
import { applyIfCurrent, switchOwner, INITIAL_OWNERSHIP } from './ownership';
import { INITIAL_SESSION, observeItem, observePlaying, observeStop, dropDelivered, adoptItem, toPayload } from './recorderSession';
import {
  EMPTY_CHECKPOINT, parseCheckpoint, parsePlayer, parsePosition, restorePosition, serializeCheckpoint, serializePlayer, serializePosition,
} from './persistence';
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
    expect(showResumeOnServer('local', true, true)).toBe(true);
    expect(showResumeOnServer('local', false, true)).toBe(false);
    expect(showResumeOnServer('local', true, false)).toBe(false); // WS down: the server can't drive this device
    expect(showResumeOnServer('server', true, true)).toBe(false);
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
  const st = (ms: number): { at: number; mono: number } => ({ at: 1_700_000_000_000 + ms, mono: ms });
  const ctx = (ms: number, playing = true) => ({ stamp: st(ms), reason: 'completed' as const, playing, newId: () => `p${ms}` });
  const info = { trackId: 1, sourceType: 'local_file', playlistId: null, serverId: 'pi-1' };

  it('a paused-loaded item starts recording when the native player plays THAT item', () => {
    let s = observeItem(INITIAL_SESSION, { itemId: 'a', info }, ctx(0, false));
    expect(s.recorder.active).toBeNull();
    s = observePlaying(s, true, 'a', st(1000), () => 'p');
    s = observeStop(s, st(31_000), 'stop');
    expect(s.recorder.completed).toHaveLength(1);
    expect(toPayload(s.recorder.completed[0] as never)).toMatchObject({ trackId: 1, listenedMs: 30_000, endReason: 'stop' });
  });

  it('playing reported for another native item does not start the pending play', () => {
    let s = observeItem(INITIAL_SESSION, { itemId: 'a', info }, ctx(0, false));
    s = observePlaying(s, true, 'b', st(1000), () => 'p');
    expect(s.recorder.active).toBeNull();
    expect(s.pending).not.toBeNull();
  });

  it('an adopted (server-started) item is never recorded', () => {
    let s = adoptItem(INITIAL_SESSION, '20', st(0));
    s = observePlaying(s, false, '20', st(10), () => 'x');
    s = observePlaying(s, true, '20', st(20), () => 'x');
    s = observeItem(s, { itemId: 'L|1|1|30', info: { ...info, trackId: 30 } }, ctx(100));
    expect(s.recorder.completed).toHaveLength(0);
    expect(s.recorder.active?.trackId).toBe(30);
  });

  it('a delivered play is dropped by id only', () => {
    let s = observeItem(INITIAL_SESSION, { itemId: 'a', info }, ctx(0));
    s = observeItem(s, { itemId: 'b', info }, ctx(10));
    s = observeItem(s, { itemId: 'c', info }, ctx(20));
    expect(dropDelivered(s, 'p0').recorder.completed.map((r) => r.id)).toEqual(['p10']);
  });

  it('payload drops a non-positive playlist id and never carries the server id', () => {
    const r = { id: 'x', trackId: 1, startedAtUtc: 'a', endedAtUtc: 'b', listenedMs: 1, endReason: 'skip' as const, sourceType: 's', playlistId: 0, serverId: 'pi-1' };
    expect(toPayload(r).playlistId).toBeNull();
    expect(toPayload(r)).not.toHaveProperty('serverId');
  });
});

describe('persistence parsing', () => {
  it('round-trips the player file and rejects garbage', () => {
    const p = {
      owner: 'local' as const, generation: 4, queue: queue([1, 2], 1), context: { type: 'playlist' as const, playlist_id: 3 },
      takeover: { endedAtUtc: '2026-11-30T08:00:00.000Z', positionMs: 42_000, historyId: 314 }, serverId: 'pi-1',
    };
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

  it('round-trips the play checkpoint, dropping malformed records', () => {
    const record = { id: 'p1', trackId: 1, startedAtUtc: 'a', endedAtUtc: 'b', listenedMs: 5, endReason: 'skip' as const, sourceType: 's', playlistId: 3, serverId: 'pi-1' };
    const c = { itemId: 'L|1|0|1', active: null, completed: [record] };
    expect(parseCheckpoint(serializeCheckpoint(c))).toEqual(c);
    const withJunk = JSON.stringify({ version: 2, itemId: null, active: null, completed: [record, { id: 3 }] });
    expect(parseCheckpoint(withJunk).completed).toEqual([record]);
    expect(parseCheckpoint('{"version":2')).toEqual(EMPTY_CHECKPOINT);
  });

  it('reads a v1 active-play file as an active play with no item id', () => {
    const v1 = { id: 'p1', trackId: 1, sourceType: 's', playlistId: null, startedAt: 1, status: 'playing', listenedMs: 9, accruedUntil: 10, positionMs: 0 };
    expect(parseCheckpoint(JSON.stringify(v1))).toMatchObject({ itemId: null, active: { id: 'p1', lastSeenAt: 10, serverId: null }, completed: [] });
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
