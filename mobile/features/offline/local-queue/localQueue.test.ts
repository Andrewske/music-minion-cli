import { describe, expect, it } from 'vitest';
import type { Track } from '@music-minion/shared';
import {
  appendTracks,
  buildQueue,
  currentTrack,
  cycleRepeat,
  EMPTY_QUEUE,
  fromPersisted,
  jumpTo,
  next,
  prev,
  removeTrack,
  shuffleTracks,
  sortTracks,
  syncUpcoming,
  toPersisted,
  upcoming,
  type LocalQueue,
  type Rng,
} from './localQueue';

const track = (id: number, extra: Partial<Track> = {}): Track => ({ id, title: `T${id}`, ...extra });
const five = [1, 2, 3, 4, 5].map((id) => track(id));

/** Mulberry32: tiny seeded PRNG for deterministic shuffles. */
const seeded = (seed: number): Rng => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const idsOf = (q: LocalQueue): number[] => q.tracks.map((t) => t.id);
const plain = (tracks: readonly Track[] = five, extra: Partial<LocalQueue> = {}): LocalQueue => ({
  ...buildQueue(tracks, { shuffle: false }, Math.random),
  ...extra,
});

describe('buildQueue', () => {
  it('keeps source order and starts at the start track', () => {
    const q = buildQueue(five, { shuffle: false, startTrackId: 3 }, Math.random);
    expect(idsOf(q)).toEqual([1, 2, 3, 4, 5]);
    expect(q.index).toBe(2);
    expect(currentTrack(q)?.id).toBe(3);
  });

  it('starts at 0 when the start track is missing', () => {
    expect(buildQueue(five, { shuffle: false, startTrackId: 99 }, Math.random).index).toBe(0);
  });

  it('shuffles deterministically for the same seed', () => {
    const a = buildQueue(five, { shuffle: true }, seeded(42));
    const b = buildQueue(five, { shuffle: true }, seeded(42));
    expect(idsOf(a)).toEqual(idsOf(b));
    expect([...idsOf(a)].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(idsOf(buildQueue(five, { shuffle: true }, seeded(7)))).not.toEqual(idsOf(a));
  });

  it('puts the start track first when shuffling', () => {
    const q = buildQueue(five, { shuffle: true, startTrackId: 4 }, seeded(1));
    expect(idsOf(q)[0]).toBe(4);
    expect(q.index).toBe(0);
    expect(q.shuffled).toBe(true);
    expect([...idsOf(q)].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('sorts when not shuffling', () => {
    const tracks = [track(1, { bpm: 128 }), track(2, { bpm: 120 }), track(3), track(4, { bpm: 140 })];
    const q = buildQueue(tracks, { shuffle: false, sort: { field: 'bpm', direction: 'desc' } }, Math.random);
    expect(idsOf(q)).toEqual([4, 1, 2, 3]);
  });

  it('handles an empty list', () => {
    const q = buildQueue([], { shuffle: true }, seeded(1));
    expect(q.index).toBe(-1);
    expect(currentTrack(q)).toBeNull();
  });
});

describe('shuffleTracks / sortTracks', () => {
  it('rng 0 always swaps with the first slot', () => {
    expect(shuffleTracks([1, 2, 3, 4], () => 0)).toEqual([2, 3, 4, 1]);
  });

  it('rng near 1 keeps order', () => {
    expect(shuffleTracks([1, 2, 3, 4], () => 0.999)).toEqual([1, 2, 3, 4]);
  });

  it('sorts strings case-insensitively and numerically, missing last', () => {
    const tracks = [track(1, { artist: 'b' }), track(2), track(3, { artist: 'A10' }), track(4, { artist: 'a9' })];
    expect(sortTracks(tracks, { field: 'artist', direction: 'asc' }).map((t) => t.id)).toEqual([4, 3, 1, 2]);
    expect(sortTracks(tracks, { field: 'artist', direction: 'desc' }).map((t) => t.id)).toEqual([1, 3, 4, 2]);
  });
});

describe('next', () => {
  it('advances and returns a play effect', () => {
    const step = next(plain(), 'user');
    expect(step.queue.index).toBe(1);
    expect(step.effect).toEqual({ type: 'play', track: five[1] });
  });

  it('stops at the end with repeat off', () => {
    const step = next(plain(five, { index: 4 }), 'ended');
    expect(step.effect).toEqual({ type: 'stop' });
    expect(step.queue).toMatchObject({ index: 4, ended: true });
  });

  it('wraps with repeat all', () => {
    const step = next(plain(five, { index: 4, repeat: 'all' }), 'ended');
    expect(step.queue.index).toBe(0);
    expect(step.effect).toEqual({ type: 'play', track: five[0] });
  });

  it('repeat one restarts on natural end but advances on skip', () => {
    const q = plain(five, { index: 2, repeat: 'one' });
    expect(next(q, 'ended')).toEqual({ queue: q, effect: { type: 'restart' } });
    expect(next(q, 'user').queue.index).toBe(3);
  });

  it('is a no-op on an empty queue', () => {
    expect(next(EMPTY_QUEUE, 'user').effect).toEqual({ type: 'none' });
  });
});

describe('prev', () => {
  it('restarts the current track after 3 s', () => {
    const step = prev(plain(five, { index: 2 }), 3001);
    expect(step.effect).toEqual({ type: 'restart' });
    expect(step.queue.index).toBe(2);
  });

  it('goes back within the first 3 s', () => {
    expect(prev(plain(five, { index: 2 }), 3000).queue.index).toBe(1);
    expect(prev(plain(five, { index: 2 }), 0).effect).toEqual({ type: 'play', track: five[1] });
  });

  it('restarts at the first track, or wraps with repeat all', () => {
    expect(prev(plain(), 500).effect).toEqual({ type: 'restart' });
    expect(prev(plain(five, { repeat: 'all' }), 500).queue.index).toBe(4);
  });

  it('clears the ended flag', () => {
    expect(prev(plain(five, { index: 4, ended: true }), 0).queue.ended).toBe(false);
  });
});

describe('jumpTo', () => {
  it('plays the chosen index', () => {
    expect(jumpTo(plain(), 3).effect).toEqual({ type: 'play', track: five[3] });
  });

  it('ignores out-of-range indexes', () => {
    const q = plain();
    expect(jumpTo(q, 5)).toEqual({ queue: q, effect: { type: 'none' } });
    expect(jumpTo(q, -1).effect).toEqual({ type: 'none' });
  });
});

describe('removeTrack', () => {
  it('removing before current shifts the index', () => {
    const step = removeTrack(plain(five, { index: 3 }), 1);
    expect(idsOf(step.queue)).toEqual([1, 3, 4, 5]);
    expect(currentTrack(step.queue)?.id).toBe(4);
    expect(step.effect).toEqual({ type: 'none' });
  });

  it('removing after current keeps the index', () => {
    const step = removeTrack(plain(five, { index: 1 }), 3);
    expect(step.queue.index).toBe(1);
  });

  it('removing current plays the next track', () => {
    const step = removeTrack(plain(five, { index: 1 }), 1);
    expect(step.effect).toEqual({ type: 'play', track: five[2] });
  });

  it('removing the last current track stops, or wraps with repeat all', () => {
    expect(removeTrack(plain(five, { index: 4 }), 4)).toMatchObject({
      effect: { type: 'stop' },
      queue: { index: 3, ended: true },
    });
    expect(removeTrack(plain(five, { index: 4, repeat: 'all' }), 4).effect).toEqual({ type: 'play', track: five[0] });
  });

  it('removing the only track empties the queue', () => {
    const step = removeTrack(plain([track(1)]), 0);
    expect(step.queue).toMatchObject({ tracks: [], index: -1 });
    expect(step.effect).toEqual({ type: 'stop' });
  });

  it('ignores bad indexes', () => {
    expect(removeTrack(plain(), 9).effect).toEqual({ type: 'none' });
  });
});

describe('appendTracks', () => {
  it('appends without changing playback', () => {
    const step = appendTracks(plain(five, { index: 1 }), [track(6)]);
    expect(idsOf(step.queue)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(step.effect).toEqual({ type: 'none' });
  });

  it('starts an empty queue', () => {
    const step = appendTracks(EMPTY_QUEUE, [track(9), track(10)]);
    expect(step.queue.index).toBe(0);
    expect(step.effect).toEqual({ type: 'play', track: track(9) });
  });

  it('continues an ended queue with the first new track', () => {
    const ended = next(plain(five, { index: 4 }), 'ended').queue;
    const step = appendTracks(ended, [track(6)]);
    expect(step.queue).toMatchObject({ index: 5, ended: false });
    expect(step.effect).toEqual({ type: 'play', track: track(6) });
  });

  it('ignores an empty append', () => {
    expect(appendTracks(plain(), []).effect).toEqual({ type: 'none' });
  });
});

describe('repeat helpers / upcoming', () => {
  it('cycles off -> all -> one -> off', () => {
    const a = cycleRepeat(plain());
    const b = cycleRepeat(a);
    expect([a, b, cycleRepeat(b)].map((q) => q.repeat)).toEqual(['all', 'one', 'off']);
  });

  it('lists the next tracks for the native queue, wrapping with repeat all', () => {
    expect(upcoming(plain(five, { index: 3 }), 2).map((t) => t.id)).toEqual([5]);
    expect(upcoming(plain(five, { index: 3, repeat: 'all' }), 3).map((t) => t.id)).toEqual([5, 1, 2]);
    expect(upcoming(plain([track(1)], { repeat: 'all' }), 2).map((t) => t.id)).toEqual([1]);
  });
});

describe('persistence', () => {
  const lookup = (known: readonly number[]) => (id: number): Track | undefined =>
    known.includes(id) ? track(id) : undefined;

  it('round-trips', () => {
    const q = buildQueue(five, { shuffle: true, startTrackId: 2, repeat: 'all' }, seeded(3));
    const moved = next(q, 'user').queue;
    const restored = fromPersisted(JSON.parse(JSON.stringify(toPersisted(moved))), lookup([1, 2, 3, 4, 5]));
    expect(restored).toEqual(moved);
  });

  it('drops unknown ids and keeps the current track when it survives', () => {
    const restored = fromPersisted(toPersisted(plain(five, { index: 3 })), lookup([1, 3, 4, 5]));
    expect(restored && idsOf(restored)).toEqual([1, 3, 4, 5]);
    expect(restored && currentTrack(restored)?.id).toBe(4);
  });

  it('moves to the next surviving track when the current one vanished', () => {
    const restored = fromPersisted(toPersisted(plain(five, { index: 2 })), lookup([1, 2, 5]));
    expect(restored && currentTrack(restored)?.id).toBe(5);
  });

  it('clamps when the current and later tracks vanished', () => {
    const restored = fromPersisted(toPersisted(plain(five, { index: 3 })), lookup([1, 2]));
    expect(restored && currentTrack(restored)?.id).toBe(2);
  });

  it('returns an empty queue when nothing survives', () => {
    expect(fromPersisted(toPersisted(plain()), lookup([]))).toMatchObject({ tracks: [], index: -1 });
  });

  it('rejects unreadable data', () => {
    expect(fromPersisted(null, lookup([1]))).toBeNull();
    expect(fromPersisted({ version: 2, trackIds: [], index: 0, repeat: 'off' }, lookup([1]))).toBeNull();
    expect(fromPersisted({ version: 1, trackIds: ['x'], index: 0, repeat: 'off' }, lookup([1]))).toBeNull();
    expect(fromPersisted({ version: 1, trackIds: [1], index: 0, repeat: 'loop' }, lookup([1]))).toBeNull();
  });
});

describe('syncUpcoming', () => {
  const at = (index: number): LocalQueue => ({ tracks: five, index, repeat: 'off', shuffled: true, ended: false });
  const ids = (q: LocalQueue): number[] => q.tracks.map((t) => t.id);

  it('keeps history + current, filters upcoming to the pool, appends new pool tracks', () => {
    const q = syncUpcoming(at(1), [track(5), track(3), track(9)]);
    expect(ids(q)).toEqual([1, 2, 3, 5, 9]);
    expect(q.index).toBe(1);
  });

  it('never re-adds the current track and is idempotent', () => {
    const once = syncUpcoming(at(2), [track(3), track(4)]);
    expect(ids(once)).toEqual([1, 2, 3, 4]);
    expect(ids(syncUpcoming(once, [track(3), track(4)]))).toEqual(ids(once));
  });

  it('an empty pool leaves only what already played', () => {
    expect(ids(syncUpcoming(at(0), []))).toEqual([1]);
  });
});
