/**
 * Server -> local takeover (plan Decision 3, Phase 2 item 5): build the local
 * queue from what RNTP is ACTUALLY playing plus the server queue the phone
 * holds, extended past the server's 100-track window from the prepared
 * playlist snapshot. Pure; the driver keeps the native item playing.
 */
import type { PlayContext, Track } from '@music-minion/shared';
import { shuffleTracks } from '../offline/local-queue/localQueue';
import type { LocalQueue, Rng } from '../offline/local-queue/localQueue';

export interface TakeoverInput {
  readonly serverQueue: readonly Track[];
  readonly serverIndex: number;
  readonly serverTrack: Track | null;
  /** Track id of RNTP's active item; null when nothing is loaded. */
  readonly activeTrackId: number | null;
  readonly context: PlayContext | null;
  readonly shuffle: boolean;
  /** Prepared playlist tracks for `context.playlist_id`, if any. */
  readonly snapshot: readonly Track[] | null;
  /** The server's open radio_history row at takeover (handback closes exactly it). */
  readonly serverHistoryId?: number | null;
}

const anchorIndex = (input: TakeoverInput, trackId: number): number => {
  if (input.serverQueue[input.serverIndex]?.id === trackId) return input.serverIndex;
  return input.serverQueue.findIndex((t) => t.id === trackId);
};

/** Server queue with the playing track guaranteed at `index`. */
const anchoredTracks = (input: TakeoverInput, trackId: number): { tracks: Track[]; index: number } | null => {
  const index = anchorIndex(input, trackId);
  if (index >= 0) return { tracks: [...input.serverQueue], index };
  if (input.serverTrack?.id !== trackId) return null;
  const after = input.serverQueue.slice(Math.max(0, input.serverIndex + 1));
  return { tracks: [input.serverTrack, ...after], index: 0 };
};

/** Snapshot tracks not already queued, in snapshot order (shuffled if shuffling). */
export const extensionTracks = (queued: readonly Track[], snapshot: readonly Track[] | null, shuffle: boolean, rng: Rng): Track[] => {
  if (!snapshot) return [];
  const seen = new Set(queued.map((t) => t.id));
  const fresh = snapshot.filter((t) => !seen.has(t.id));
  return shuffle ? shuffleTracks(fresh, rng) : fresh;
};

export const buildTakeoverQueue = (input: TakeoverInput, rng: Rng): LocalQueue | null => {
  const trackId = input.activeTrackId ?? input.serverTrack?.id ?? null;
  if (trackId === null) return null;
  const anchored = anchoredTracks(input, trackId);
  if (!anchored) return null;
  const tracks = [...anchored.tracks, ...extensionTracks(anchored.tracks, input.snapshot, input.shuffle, rng)];
  return { tracks, index: anchored.index, repeat: 'off', shuffled: input.shuffle, ended: false };
};
