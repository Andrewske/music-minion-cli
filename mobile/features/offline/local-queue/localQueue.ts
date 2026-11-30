import type { Track } from '@music-minion/shared';

/**
 * Pure queue reducer for the mobile-only local player (offline plan, Decision 3).
 * Playback position belongs to the player; `prev` takes it as an argument.
 */

export type RepeatMode = 'off' | 'all' | 'one';
export type SortDirection = 'asc' | 'desc';
export type SortableField = 'title' | 'artist' | 'album' | 'genre' | 'year' | 'bpm' | 'duration' | 'elo_rating';

export interface QueueSort {
  readonly field: SortableField;
  readonly direction: SortDirection;
}

export interface BuildOptions {
  readonly shuffle: boolean;
  readonly sort?: QueueSort | null;
  readonly startTrackId?: number | null;
  readonly repeat?: RepeatMode;
}

/** Returns a float in [0, 1). Injected so shuffles are deterministic in tests. */
export type Rng = () => number;

export interface LocalQueue {
  readonly tracks: readonly Track[];
  /** -1 only when `tracks` is empty. */
  readonly index: number;
  readonly repeat: RepeatMode;
  readonly shuffled: boolean;
  /** True after the last track finished with repeat off. */
  readonly ended: boolean;
}

/** What the player should do after a queue step. */
export type QueueEffect =
  | { readonly type: 'play'; readonly track: Track }
  | { readonly type: 'restart' }
  | { readonly type: 'stop' }
  | { readonly type: 'none' };

export interface QueueStep {
  readonly queue: LocalQueue;
  readonly effect: QueueEffect;
}

/** Previous within this many ms of the start goes back a track; later it restarts. */
export const PREV_RESTART_THRESHOLD_MS = 3000;

export const EMPTY_QUEUE: LocalQueue = { tracks: [], index: -1, repeat: 'off', shuffled: false, ended: false };

export const currentTrack = (queue: LocalQueue): Track | null => queue.tracks[queue.index] ?? null;

/** Fisher-Yates over a copy. */
export const shuffleTracks = <T>(items: readonly T[], rng: Rng): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

type SortValue = string | number | undefined;

const compareValues = (a: SortValue, b: SortValue): number => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { sensitivity: 'base', numeric: true });
};

/** Stable sort; tracks missing the field go last in either direction. */
export const sortTracks = (tracks: readonly Track[], sort: QueueSort): Track[] => {
  const sign = sort.direction === 'asc' ? 1 : -1;
  return [...tracks].sort((a, b) => {
    const va: SortValue = a[sort.field];
    const vb: SortValue = b[sort.field];
    if (va === undefined || vb === undefined) return Number(va === undefined) - Number(vb === undefined);
    return sign * compareValues(va, vb);
  });
};

const orderTracks = (tracks: readonly Track[], opts: BuildOptions, rng: Rng): Track[] => {
  if (opts.shuffle) {
    const start = tracks.find((t) => t.id === opts.startTrackId);
    const rest = start ? tracks.filter((t) => t !== start) : tracks;
    return start ? [start, ...shuffleTracks(rest, rng)] : shuffleTracks(rest, rng);
  }
  return opts.sort ? sortTracks(tracks, opts.sort) : [...tracks];
};

/** Shuffle puts the start track first; otherwise the queue starts at it. */
export const buildQueue = (tracks: readonly Track[], opts: BuildOptions, rng: Rng): LocalQueue => {
  const ordered = orderTracks(tracks, opts, rng);
  const startIndex = Math.max(0, ordered.findIndex((t) => t.id === opts.startTrackId));
  return {
    tracks: ordered,
    index: ordered.length === 0 ? -1 : startIndex,
    repeat: opts.repeat ?? 'off',
    shuffled: opts.shuffle,
    ended: false,
  };
};

const playAt = (queue: LocalQueue, index: number): QueueStep => {
  const next = { ...queue, index, ended: false };
  const track = next.tracks[index];
  return track ? { queue: next, effect: { type: 'play', track } } : { queue: next, effect: { type: 'none' } };
};

const restart = (queue: LocalQueue): QueueStep => ({ queue: { ...queue, ended: false }, effect: { type: 'restart' } });

/**
 * Advance. `ended` = the track finished on its own (repeat-one restarts it);
 * `user` = skip (repeat-one still advances, like most players).
 */
export const next = (queue: LocalQueue, reason: 'user' | 'ended'): QueueStep => {
  if (queue.tracks.length === 0) return { queue, effect: { type: 'none' } };
  if (reason === 'ended' && queue.repeat === 'one') return restart(queue);
  if (queue.index < queue.tracks.length - 1) return playAt(queue, queue.index + 1);
  if (queue.repeat === 'all') return playAt(queue, 0);
  return { queue: { ...queue, ended: true }, effect: { type: 'stop' } };
};

/** Matches the server: > 3 s in restarts; otherwise step back, restarting at the first track. */
export const prev = (queue: LocalQueue, positionMs: number): QueueStep => {
  if (queue.tracks.length === 0) return { queue, effect: { type: 'none' } };
  if (positionMs > PREV_RESTART_THRESHOLD_MS) return restart(queue);
  if (queue.index > 0) return playAt(queue, queue.index - 1);
  if (queue.repeat === 'all') return playAt(queue, queue.tracks.length - 1);
  return restart(queue);
};

export const jumpTo = (queue: LocalQueue, index: number): QueueStep => {
  const valid = Number.isInteger(index) && index >= 0 && index < queue.tracks.length;
  return valid ? playAt(queue, index) : { queue, effect: { type: 'none' } };
};

const removedCurrent = (queue: LocalQueue, tracks: readonly Track[]): QueueStep => {
  if (tracks.length === 0) return { queue: { ...queue, tracks, index: -1 }, effect: { type: 'stop' } };
  const wraps = queue.index >= tracks.length;
  if (wraps && queue.repeat !== 'all') {
    return { queue: { ...queue, tracks, index: tracks.length - 1, ended: true }, effect: { type: 'stop' } };
  }
  return playAt({ ...queue, tracks }, wraps ? 0 : queue.index);
};

/** Remove by queue position. Removing the current track plays the one after it. */
export const removeTrack = (queue: LocalQueue, index: number): QueueStep => {
  if (index < 0 || index >= queue.tracks.length) return { queue, effect: { type: 'none' } };
  const tracks = queue.tracks.filter((_, i) => i !== index);
  if (index === queue.index) return removedCurrent(queue, tracks);
  const shift = index < queue.index ? 1 : 0;
  return { queue: { ...queue, tracks, index: queue.index - shift }, effect: { type: 'none' } };
};

/** Append; an empty or ended queue starts playing the first appended track. */
export const appendTracks = (queue: LocalQueue, added: readonly Track[]): QueueStep => {
  if (added.length === 0) return { queue, effect: { type: 'none' } };
  const grown = { ...queue, tracks: [...queue.tracks, ...added] };
  if (queue.tracks.length === 0) return playAt(grown, 0);
  return queue.ended ? playAt(grown, queue.index + 1) : { queue: grown, effect: { type: 'none' } };
};

/**
 * Replace what plays after the current track with `pool` (organizer: the
 * session's unassigned tracks). History and the current track stay; upcoming
 * tracks keep their order when still in the pool, pool tracks not queued yet
 * go last. The current track never changes, so nothing restarts.
 */
export const syncUpcoming = (queue: LocalQueue, pool: readonly Track[]): LocalQueue => {
  const head = queue.tracks.slice(0, queue.index + 1);
  const current = currentTrack(queue);
  const poolIds = new Set(pool.map((t) => t.id));
  const kept = queue.tracks.slice(queue.index + 1).filter((t) => poolIds.has(t.id));
  const queued = new Set([...kept.map((t) => t.id), ...(current ? [current.id] : [])]);
  const added = pool.filter((t) => !queued.has(t.id));
  return { ...queue, tracks: [...head, ...kept, ...added] };
};

export const setRepeat = (queue: LocalQueue, repeat: RepeatMode): LocalQueue => ({ ...queue, repeat });

/** Cycles off -> all -> one -> off, like the lockscreen repeat button. */
export const cycleRepeat = (queue: LocalQueue): LocalQueue => {
  const order: readonly RepeatMode[] = ['off', 'all', 'one'];
  return setRepeat(queue, order[(order.indexOf(queue.repeat) + 1) % order.length]);
};

/** The next `count` tracks after the current one (for RNTP's native queue). */
export const upcoming = (queue: LocalQueue, count: number): Track[] => {
  const after = queue.tracks.slice(queue.index + 1, queue.index + 1 + count);
  const short = count - after.length;
  if (queue.repeat !== 'all' || short <= 0) return after;
  return [...after, ...queue.tracks.slice(0, Math.min(short, queue.index + 1))];
};

export interface PersistedQueue {
  readonly version: 1;
  readonly trackIds: readonly number[];
  readonly index: number;
  readonly repeat: RepeatMode;
  readonly shuffled: boolean;
  readonly ended: boolean;
}

export const toPersisted = (queue: LocalQueue): PersistedQueue => ({
  version: 1,
  trackIds: queue.tracks.map((t) => t.id),
  index: queue.index,
  repeat: queue.repeat,
  shuffled: queue.shuffled,
  ended: queue.ended,
});

const REPEAT_MODES: readonly string[] = ['off', 'all', 'one'];

const isPersistedQueue = (value: unknown): value is PersistedQueue => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const idsOk = Array.isArray(v.trackIds) && v.trackIds.every((id) => Number.isInteger(id));
  return v.version === 1 && idsOk && Number.isInteger(v.index) && REPEAT_MODES.includes(String(v.repeat));
};

/** Index of the persisted current track after unknown ids were dropped. */
const restoredIndex = (persisted: PersistedQueue, kept: readonly boolean[]): number => {
  const before = kept.slice(0, Math.max(0, persisted.index)).filter(Boolean).length;
  const total = kept.filter(Boolean).length;
  if (total === 0) return -1;
  return Math.min(before, total - 1);
};

/**
 * Rebuild from a persisted file. Ids the snapshot no longer knows are dropped;
 * if the current track vanished, the next surviving track becomes current.
 * Returns null for unreadable data.
 */
export const fromPersisted = (raw: unknown, lookup: (id: number) => Track | undefined): LocalQueue | null => {
  if (!isPersistedQueue(raw)) return null;
  const resolved = raw.trackIds.map(lookup);
  const tracks = resolved.filter((t): t is Track => t !== undefined);
  return {
    tracks,
    index: restoredIndex(raw, resolved.map((t) => t !== undefined)),
    repeat: raw.repeat,
    shuffled: raw.shuffled === true,
    ended: raw.ended === true,
  };
};
