import { DEFAULT_RATING, rateComparison } from './elo';

/**
 * Offline comparisons (plan Phase 4c): the server's pair picker and rating
 * update rerun over a prepared snapshot plus pending local comparisons.
 */

/** A `playlist_elo_ratings` row. A track without a row has no entry. */
export interface PlaylistRating {
  readonly rating: number;
  readonly comparisonCount: number;
  readonly wins: number;
  readonly losses: number;
}

export type RatingTable = Readonly<Record<number, PlaylistRating>>;

export interface ComparisonSnapshot {
  readonly playlistId: number;
  /** Playlist member ids, in playlist order. */
  readonly trackIds: readonly number[];
  readonly ratings: RatingTable;
  /** Compared pairs touching these tracks, from ALL playlists (the server's rule). */
  readonly comparedPairs: readonly (readonly [number, number])[];
}

/** A `comparison.record` command not yet applied on the server. */
export interface PendingComparison {
  readonly playlistId: number;
  readonly trackAId: number;
  readonly trackBId: number;
  readonly winnerId: number;
}

export type Rng = () => number;

export type PairPick =
  | { readonly kind: 'pair'; readonly trackAId: number; readonly trackBId: number }
  | { readonly kind: 'not-enough-tracks'; readonly available: number }
  /** Server's RankingComplete: the randomly picked track has faced every other track. */
  | { readonly kind: 'complete'; readonly trackAId: number };

export interface PickOptions {
  /** Restrict both picks to tracks whose audio is on the phone. */
  readonly isOnDevice?: (trackId: number) => boolean;
}

/** The server takes candidates from the 10 lowest comparison counts. */
export const CANDIDATE_POOL_SIZE = 10;

const NO_ROW: PlaylistRating = { rating: DEFAULT_RATING, comparisonCount: 0, wins: 0, losses: 0 };

const ratingOf = (table: RatingTable, trackId: number): PlaylistRating => table[trackId] ?? NO_ROW;

const bumped = (row: PlaylistRating, rating: number, won: boolean): PlaylistRating => ({
  rating,
  comparisonCount: row.comparisonCount + 1,
  wins: row.wins + (won ? 1 : 0),
  losses: row.losses + (won ? 0 : 1),
});

/** One comparison, mirroring `record_playlist_comparison` + `_update_playlist_rating`. */
export const applyComparison = (table: RatingTable, c: PendingComparison): RatingTable => {
  const a = ratingOf(table, c.trackAId);
  const b = ratingOf(table, c.trackBId);
  const aWon = c.winnerId === c.trackAId;
  const outcome = rateComparison(a.rating, b.rating, aWon);
  return {
    ...table,
    [c.trackAId]: bumped(a, outcome.trackANew, aWon),
    [c.trackBId]: bumped(b, outcome.trackBNew, c.winnerId === c.trackBId),
  };
};

/** Snapshot ratings with this playlist's pending comparisons applied in outbox order. */
export const projectRatings = (snapshot: ComparisonSnapshot, pending: readonly PendingComparison[]): RatingTable =>
  pending.filter((c) => c.playlistId === snapshot.playlistId).reduce(applyComparison, snapshot.ratings);

/** Opponents `trackId` has faced, in any playlist, including pending local comparisons. */
export const facedBy = (
  trackId: number,
  comparedPairs: ComparisonSnapshot['comparedPairs'],
  pending: readonly PendingComparison[],
): ReadonlySet<number> => {
  const pairs = [...comparedPairs, ...pending.map((c) => [c.trackAId, c.trackBId] as const)];
  const opponents = pairs.flatMap(([a, b]) => (a === trackId ? [b] : b === trackId ? [a] : []));
  return new Set(opponents);
};

const pickRandom = <T>(items: readonly T[], rng: Rng): T => items[Math.min(items.length - 1, Math.floor(rng() * items.length))];

/** Step 1 sorts by COALESCE(count, 0); JS sort is stable so ties keep playlist order. */
const candidatePool = (ids: readonly number[], table: RatingTable): number[] =>
  [...ids]
    .sort((x, y) => ratingOf(table, x).comparisonCount - ratingOf(table, y).comparisonCount)
    .slice(0, CANDIDATE_POOL_SIZE);

/** Step 2 sorts by the raw column: SQLite puts NULL (no rating row) before 0. */
const partnerKey = (table: RatingTable, id: number): number => {
  const row = table[id];
  return row === undefined ? -1 : row.comparisonCount;
};

const pickPartner = (ids: readonly number[], table: RatingTable, rng: Rng): number => {
  const lowest = Math.min(...ids.map((id) => partnerKey(table, id)));
  return pickRandom(ids.filter((id) => partnerKey(table, id) === lowest), rng);
};

/**
 * Port of `get_next_playlist_pair` (domain/rating/database.py): random track
 * from the 10 least-compared, partnered with the least-compared track it has
 * never faced (random tiebreak). Like the server, this reports `complete` when
 * the chosen track has faced everyone, even if other tracks still have pairs.
 */
export const pickNextPair = (
  snapshot: ComparisonSnapshot,
  pending: readonly PendingComparison[],
  rng: Rng,
  opts: PickOptions = {},
): PairPick => {
  const keep = opts.isOnDevice ?? ((): boolean => true);
  const ids = [...new Set(snapshot.trackIds)].filter(keep);
  if (ids.length < 2) return { kind: 'not-enough-tracks', available: ids.length };
  const table = projectRatings(snapshot, pending);
  const trackAId = pickRandom(candidatePool(ids, table), rng);
  const faced = facedBy(trackAId, snapshot.comparedPairs, pending);
  const partners = ids.filter((id) => id !== trackAId && !faced.has(id));
  if (partners.length === 0) return { kind: 'complete', trackAId };
  return { kind: 'pair', trackAId, trackBId: pickPartner(partners, table, rng) };
};
