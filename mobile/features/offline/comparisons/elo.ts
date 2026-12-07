/**
 * Port of src/music_minion/domain/rating/elo.py (`expected_score`,
 * `update_ratings`) and the rating step in web/backend/routers/comparisons.py
 * `record_comparison` (fixed K = 32, default rating 1500).
 */

export const DEFAULT_RATING = 1500;
/** `record_comparison` hardcodes k_factor = 32 (the adaptive get_k_factor is unused there). */
export const RECORD_K_FACTOR = 32;

export const expectedScore = (ratingA: number, ratingB: number): number =>
  1 / (1 + 10 ** ((ratingB - ratingA) / 400));

/** Returns [newWinnerRating, newLoserRating]. */
export const updateRatings = (
  winnerRating: number,
  loserRating: number,
  kFactor: number,
): readonly [number, number] => {
  const expectedWinner = expectedScore(winnerRating, loserRating);
  const expectedLoser = expectedScore(loserRating, winnerRating);
  return [
    winnerRating + kFactor * (1.0 - expectedWinner),
    loserRating + kFactor * (0.0 - expectedLoser),
  ];
};

export interface PairOutcome {
  readonly trackANew: number;
  readonly trackBNew: number;
  /** Rating gained by the winner, as the endpoint's `rating_delta`. */
  readonly ratingDelta: number;
}

/** Same branch structure as `record_comparison`: anything but A winning counts as B winning. */
export const rateComparison = (
  trackARating: number,
  trackBRating: number,
  aWon: boolean,
  kFactor: number = RECORD_K_FACTOR,
): PairOutcome => {
  if (aWon) {
    const [trackANew, trackBNew] = updateRatings(trackARating, trackBRating, kFactor);
    return { trackANew, trackBNew, ratingDelta: trackANew - trackARating };
  }
  const [trackBNew, trackANew] = updateRatings(trackBRating, trackARating, kFactor);
  return { trackANew, trackBNew, ratingDelta: trackBNew - trackBRating };
};
