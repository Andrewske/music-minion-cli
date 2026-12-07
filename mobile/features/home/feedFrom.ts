import type { Track } from '@music-minion/shared';

/**
 * Ids to play when a Home row is tapped: that track and everything after it.
 * Looked up by id, so a list that changed since the tap still plays the
 * tapped track; one no longer in the list plays on its own.
 */
export function feedFrom(tracks: readonly Track[], trackId: number): number[] {
  const at = tracks.findIndex((t) => t.id === trackId);
  return at < 0 ? [trackId] : tracks.slice(at).map((t) => t.id);
}
