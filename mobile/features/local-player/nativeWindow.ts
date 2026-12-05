/**
 * The slice of the local queue handed to RNTP's native queue: the current
 * item plus the next two, so natural transitions and lockscreen/headset next
 * work while JS sleeps. JS tops the window up after each transition.
 */
import type { MediaItem } from '@rntp/player';
import type { Track } from '@music-minion/shared';
import { jumpTo } from '../offline/local-queue/localQueue';
import type { LocalQueue } from '../offline/local-queue/localQueue';
import { encodeLocalId, parseItemId } from './mediaIds';

export const WINDOW_AHEAD = 2;

export interface WindowEntry {
  readonly index: number;
  readonly track: Track;
}

/** Queue slots after the current one, wrapping only with repeat-all. */
const aheadIndices = (queue: LocalQueue, ahead: number): number[] => {
  const len = queue.tracks.length;
  return Array.from({ length: ahead }, (_, k) => queue.index + k + 1)
    .map((i) => (i < len ? i : queue.repeat === 'all' ? i - len : -1))
    .filter((i) => i >= 0 && i < len && i !== queue.index);
};

export const aheadEntries = (queue: LocalQueue, ahead: number = WINDOW_AHEAD): WindowEntry[] =>
  aheadIndices(queue, ahead).map((index) => ({ index, track: queue.tracks[index] as Track }));

export const windowEntries = (queue: LocalQueue, ahead: number = WINDOW_AHEAD): WindowEntry[] => {
  const current = queue.tracks[queue.index];
  return current ? [{ index: queue.index, track: current }, ...aheadEntries(queue, ahead)] : [];
};

export const entryId = (generation: number, entry: WindowEntry): string =>
  encodeLocalId({ generation, index: entry.index, trackId: entry.track.id });

/**
 * Local-mode media item. No artworkUrl: the backend artwork route is
 * unreachable offline. # TODO: check on the Pixel whether Media3 shows the
 * file's embedded art on the lockscreen without one (plan Phase 2 item 7).
 */
export const toMediaItem = (generation: number, entry: WindowEntry, url: string): MediaItem => ({
  mediaId: entryId(generation, entry),
  url,
  title: entry.track.title,
  artist: entry.track.artist ?? 'Unknown Artist',
  duration: entry.track.duration,
});

/**
 * Point the queue at the native active item. Returns null when the item is
 * stale (older generation), foreign (server item) or doesn't match the slot.
 */
export const followNative = (queue: LocalQueue, generation: number, mediaId: string | null | undefined): LocalQueue | null => {
  const parsed = parseItemId(mediaId);
  if (parsed.kind !== 'local' || parsed.generation !== generation) return null;
  if (queue.tracks[parsed.index]?.id !== parsed.trackId) return null;
  return parsed.index === queue.index ? queue : jumpTo(queue, parsed.index).queue;
};

export interface TopUpPlan {
  /** Remove native items [from, to) after the active item that no longer match. */
  readonly removeAfter: readonly [number, number] | null;
  readonly add: readonly WindowEntry[];
  /** Remove native items [0, trimBefore) once the rest is applied. */
  readonly trimBefore: number;
}

const commonPrefix = (a: readonly string[], b: readonly string[]): number => {
  const limit = Math.min(a.length, b.length);
  const firstDiff = Array.from({ length: limit }, (_, i) => i).find((i) => a[i] !== b[i]);
  return firstDiff ?? limit;
};

/** Diff the native queue against the window the local queue wants. */
export const planTopUp = (
  queue: LocalQueue,
  generation: number,
  nativeIds: readonly string[],
  activeIndex: number,
): TopUpPlan => {
  const wanted = aheadEntries(queue);
  const existing = nativeIds.slice(activeIndex + 1);
  const keep = commonPrefix(existing, wanted.map((e) => entryId(generation, e)));
  const removeFrom = activeIndex + 1 + keep;
  return {
    removeAfter: removeFrom < nativeIds.length ? [removeFrom, nativeIds.length] : null,
    add: wanted.slice(keep),
    trimBefore: Math.max(0, activeIndex),
  };
};

export const isEmptyPlan = (plan: TopUpPlan): boolean =>
  plan.removeAfter === null && plan.add.length === 0 && plan.trimBefore === 0;
