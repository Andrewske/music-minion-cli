import { describe, expect, it } from 'vitest';
import {
  applyComparison,
  facedBy,
  pickNextPair,
  projectRatings,
  type ComparisonSnapshot,
  type PendingComparison,
  type PlaylistRating,
} from './comparisons';
import { expectedScore, rateComparison, RECORD_K_FACTOR, updateRatings } from './elo';

/**
 * Vectors from the Python implementation:
 *   uv run python -c "from music_minion.domain.rating.elo import update_ratings; ..."
 * update_ratings(winner, loser, 32) for each pair below.
 */
const PYTHON_UPDATE_VECTORS: readonly [[number, number], [number, number]][] = [
  [[1500, 1500], [1516.0, 1484.0]],
  [[1516, 1484], [1530.5304984710244, 1469.4695015289756]],
  [[1700, 1400], [1704.8313458307623, 1395.1686541692377]],
  [[1400, 1700], [1427.1686541692377, 1672.8313458307623]],
  [[1523.456, 1611.789], [1543.438444864, 1591.8065551359998]],
  [[2000, 1000], [2000.1008738938642, 999.8991261061357]],
];

/**
 * Python, three tracks from 1500, record_comparison's branch logic applied to
 * (a, b, winner) = (1,2,1), (2,3,3), (1,3,1), (1,2,2).
 */
const PYTHON_SEQUENCE_RESULT: Record<number, number> = {
  1: 1513.0859794412563,
  2: 1487.6164192220965,
  3: 1499.2976013366472,
};

const cmp = (trackAId: number, trackBId: number, winnerId: number, playlistId = 1): PendingComparison => ({
  playlistId,
  trackAId,
  trackBId,
  winnerId,
});

const row = (comparisonCount: number, rating = 1500): PlaylistRating => ({
  rating,
  comparisonCount,
  wins: 0,
  losses: comparisonCount,
});

const snapshot = (over: Partial<ComparisonSnapshot> = {}): ComparisonSnapshot => ({
  playlistId: 1,
  trackIds: [1, 2, 3, 4],
  ratings: {},
  comparedPairs: [],
  ...over,
});

/** Returns the values in order, then repeats the last. */
const scripted = (...values: number[]) => {
  let i = 0;
  return (): number => values[Math.min(i++, values.length - 1)];
};

describe('elo parity with Python', () => {
  it.each(PYTHON_UPDATE_VECTORS)('update_ratings(%j)', ([w, l], [expW, expL]) => {
    const [newW, newL] = updateRatings(w, l, RECORD_K_FACTOR);
    expect(newW).toBeCloseTo(expW, 9);
    expect(newL).toBeCloseTo(expL, 9);
  });

  it('expected scores are symmetric', () => {
    expect(expectedScore(1500, 1500)).toBe(0.5);
    expect(expectedScore(1700, 1500) + expectedScore(1500, 1700)).toBeCloseTo(1, 12);
  });

  it('rateComparison follows record_comparison branches and delta', () => {
    expect(rateComparison(1500, 1500, true)).toEqual({ trackANew: 1516, trackBNew: 1484, ratingDelta: 16 });
    expect(rateComparison(1500, 1500, false)).toEqual({ trackANew: 1484, trackBNew: 1516, ratingDelta: 16 });
  });

  it('replaying a sequence matches Python', () => {
    const table = projectRatings(snapshot({ trackIds: [1, 2, 3] }), [cmp(1, 2, 1), cmp(2, 3, 3), cmp(1, 3, 1), cmp(1, 2, 2)]);
    for (const id of [1, 2, 3]) expect(table[id].rating).toBeCloseTo(PYTHON_SEQUENCE_RESULT[id], 9);
    expect(table[1]).toMatchObject({ comparisonCount: 3, wins: 2, losses: 1 });
    expect(table[2]).toMatchObject({ comparisonCount: 3, wins: 1, losses: 2 });
    expect(table[3]).toMatchObject({ comparisonCount: 2, wins: 1, losses: 1 });
  });
});

describe('projectRatings / applyComparison', () => {
  it('starts missing rows at 1500 and builds on existing rows', () => {
    const table = applyComparison({ 2: { rating: 1600, comparisonCount: 4, wins: 3, losses: 1 } }, cmp(1, 2, 1));
    const [w, l] = updateRatings(1500, 1600, 32);
    expect(table[1]).toEqual({ rating: w, comparisonCount: 1, wins: 1, losses: 0 });
    expect(table[2]).toEqual({ rating: l, comparisonCount: 5, wins: 3, losses: 2 });
  });

  it('ignores pending comparisons from other playlists and never mutates the snapshot', () => {
    const snap = snapshot();
    expect(projectRatings(snap, [cmp(1, 2, 1, 99)])).toBe(snap.ratings);
    projectRatings(snap, [cmp(1, 2, 1)]);
    expect(snap.ratings).toEqual({});
  });

  it('order matters (ELO is path dependent)', () => {
    const ab = projectRatings(snapshot(), [cmp(1, 2, 1), cmp(1, 3, 3)]);
    const ba = projectRatings(snapshot(), [cmp(1, 3, 3), cmp(1, 2, 1)]);
    expect(ab[1].rating).not.toBeCloseTo(ba[1].rating, 6);
  });
});

describe('facedBy', () => {
  it('merges global history and pending comparisons from any playlist', () => {
    const faced = facedBy(1, [[1, 2], [3, 1], [4, 5]], [cmp(6, 1, 6, 42)]);
    expect([...faced].sort()).toEqual([2, 3, 6]);
  });
});

describe('pickNextPair', () => {
  it('needs two tracks', () => {
    expect(pickNextPair(snapshot({ trackIds: [1] }), [], Math.random)).toEqual({ kind: 'not-enough-tracks', available: 1 });
    expect(pickNextPair(snapshot({ trackIds: [1, 1] }), [], Math.random)).toEqual({ kind: 'not-enough-tracks', available: 1 });
  });

  it('picks track A from the 10 lowest comparison counts', () => {
    const trackIds = Array.from({ length: 15 }, (_, i) => i + 1);
    const ratings = Object.fromEntries(trackIds.map((id) => [id, row(id <= 5 ? 50 : id)]));
    const pick = pickNextPair(snapshot({ trackIds, ratings }), [], scripted(0.99, 0));
    // Lowest 10 counts are ids 6..15 (counts 6..15); index 9 of the pool is id 15.
    expect(pick).toMatchObject({ kind: 'pair', trackAId: 15 });
  });

  it('partners with the lowest-count unfaced track, tracks without a row first', () => {
    const ratings = { 1: row(0), 2: row(0), 3: row(2) };
    const pick = pickNextPair(snapshot({ ratings, comparedPairs: [[1, 2]] }), [], scripted(0));
    // A = 1 (pool order 1,2,4,3 by coalesced count). Unfaced: 3 (count 2), 4 (no row -> NULL first).
    expect(pick).toEqual({ kind: 'pair', trackAId: 1, trackBId: 4 });
  });

  it('breaks partner ties with the rng', () => {
    const snap = snapshot({ ratings: { 2: row(1), 3: row(1), 4: row(1), 1: row(0) } });
    expect(pickNextPair(snap, [], scripted(0, 0))).toEqual({ kind: 'pair', trackAId: 1, trackBId: 2 });
    expect(pickNextPair(snap, [], scripted(0, 0.99))).toEqual({ kind: 'pair', trackAId: 1, trackBId: 4 });
  });

  it('counts pending comparisons so the same pair is not offered twice offline', () => {
    const snap = snapshot({ trackIds: [1, 2, 3] });
    const pending = [cmp(1, 2, 1)];
    // After the pending one, 3 is the only track with count 0, so it is picked as A.
    const pick = pickNextPair(snap, pending, scripted(0, 0));
    expect(pick).toEqual({ kind: 'pair', trackAId: 3, trackBId: 1 });
    const next = pickNextPair(snap, [...pending, cmp(3, 1, 3)], scripted(0));
    expect(next).toEqual({ kind: 'pair', trackAId: 2, trackBId: 3 });
  });

  it('reports complete when the chosen track has faced everyone', () => {
    const snap = snapshot({ trackIds: [1, 2, 3], comparedPairs: [[1, 2]] });
    expect(pickNextPair(snap, [cmp(3, 1, 1, 7)], scripted(0))).toEqual({ kind: 'complete', trackAId: 1 });
  });

  it('can restrict picks to on-device tracks', () => {
    const onDevice = new Set([2, 4]);
    const pick = pickNextPair(snapshot(), [], Math.random, { isOnDevice: (id) => onDevice.has(id) });
    expect(pick.kind).toBe('pair');
    if (pick.kind === 'pair') expect(new Set([pick.trackAId, pick.trackBId])).toEqual(onDevice);
    expect(pickNextPair(snapshot(), [], Math.random, { isOnDevice: (id) => id === 1 })).toMatchObject({
      kind: 'not-enough-tracks',
    });
  });

  it('never pairs a track with itself or a faced opponent across many seeds', () => {
    const snap = snapshot({ trackIds: [1, 2, 3, 4, 5, 6], comparedPairs: [[1, 2], [3, 4]] });
    const pending = [cmp(5, 6, 5)];
    for (let s = 0; s < 50; s++) {
      const rng = scripted((s % 10) / 10, ((s * 7) % 10) / 10);
      const pick = pickNextPair(snap, pending, rng);
      if (pick.kind !== 'pair') continue;
      expect(pick.trackAId).not.toBe(pick.trackBId);
      expect(facedBy(pick.trackAId, snap.comparedPairs, pending).has(pick.trackBId)).toBe(false);
    }
  });
});
