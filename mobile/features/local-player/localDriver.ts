/**
 * Local-mode RNTP driver. Every local transition (UI buttons, remote
 * handlers, foreground listeners, the headless handler) goes through these
 * functions, and each one reads the native player instead of counting: the
 * queue follows the native active item's media id, so an event delivered
 * twice, or a skip racing a natural transition, can't double-advance.
 *
 * Generation fencing: native items carry the generation they were queued
 * under (mediaIds.ts). Items from an older generation, and events arriving
 * while the server owns playback, are dropped.
 */
import { Event, PlaybackState, RepeatMode } from '@rntp/player';
import type { BackgroundEvent, MediaItem, MediaItemTransitionReason } from '@rntp/player';
import type { PlayContext, Track } from '@music-minion/shared';
import { buildQueue, currentTrack, next as nextStep, prev as prevStep, jumpTo, shuffleTracks, syncUpcoming } from '../offline/local-queue/localQueue';
import type { LocalQueue, QueueStep, Rng } from '../offline/local-queue/localQueue';
import { recoverAfterCrash } from '../offline/play-recorder/playRecorder';
import type { EndReason } from '../offline/play-recorder/playRecorder';
import type { PlaybackSource } from '../local-library/resolver';
import { switchOwner } from './ownership';
import { entryId, followNative, planTopUp, toMediaItem, windowEntries } from './nativeWindow';
import type { WindowEntry } from './nativeWindow';
import { buildTakeoverQueue } from './takeover';
import type { TakeoverInput } from './takeover';
import {
  adoptItem, drainRecords, observeItem, observePlaying, observePosition, observeRepeat, observeStop, toPayload,
} from './recorderSession';
import type { PlayInfo } from './recorderSession';
import {
  ACTIVE_PLAY_FILE, POSITION_FILE, QUEUE_FILE, parseActivePlay, parsePlayer, parsePosition, restorePosition,
  serializePlayer, serializePosition,
} from './persistence';
import type { LocalPlayerState, LocalPlayerStore } from './localPlayerStore';
import type { EnqueueCommand, FileStore } from './seams';

/** The RNTP calls the driver makes (a subset of the default export). */
export interface RntpPort {
  setMediaItems: (items: MediaItem[], startIndex?: number) => void;
  addMediaItems: (items: MediaItem[]) => void;
  removeMediaItems: (fromIndex: number, toIndex: number) => void;
  replaceMediaItem: (index: number, item: MediaItem) => void;
  skipToNext: () => void;
  seekTo: (positionSec: number) => void;
  play: () => void;
  pause: () => void;
  setRepeatMode: (mode: RepeatMode) => void;
  getQueue: () => MediaItem[];
  getActiveMediaItemIndex: () => number | null;
  getProgress: () => { position: number };
  isPlaying: () => boolean;
}

export interface LocalDriverDeps {
  store: LocalPlayerStore;
  rntp: RntpPort;
  resolve: (track: Track) => PlaybackSource;
  streamSource: (trackId: number) => PlaybackSource;
  dropLocalFile: (relpath: string) => void;
  isApiReachable: () => boolean;
  enqueueCommand: EnqueueCommand;
  files: FileStore;
  now: () => number;
  newId: () => string;
  rng: Rng;
}

/** Consecutive load failures before local playback gives up (no runaway walk). */
export const MAX_CONSECUTIVE_ERRORS = 5;
export const OFFLINE_BREAKER_MESSAGE = 'Several tracks in a row failed to play. Check the local music folder.';

type Patch = Partial<LocalPlayerState>;

const get = (deps: LocalDriverDeps): LocalPlayerState => deps.store.getState();
const patch = (deps: LocalDriverDeps, p: Patch): void => deps.store.setState(p);
const patchRuntime = (deps: LocalDriverDeps, p: Partial<LocalPlayerState['runtime']>): void =>
  patch(deps, { runtime: { ...get(deps).runtime, ...p } });
const isLocal = (deps: LocalDriverDeps): boolean => get(deps).ownership.owner === 'local';
const positionMs = (deps: LocalDriverDeps): number => Math.round(deps.rntp.getProgress().position * 1000);
const nativeIds = (deps: LocalDriverDeps): string[] => deps.rntp.getQueue().map((i) => i.mediaId ?? '');
const activeIndex = (deps: LocalDriverDeps): number => deps.rntp.getActiveMediaItemIndex() ?? 0;
const activeId = (deps: LocalDriverDeps): string | null => nativeIds(deps)[activeIndex(deps)] ?? null;

// ── persistence ──────────────────────────────────────────────────────────

export function persistQueue(deps: LocalDriverDeps): void {
  const s = get(deps);
  deps.files.write(QUEUE_FILE, serializePlayer({ owner: s.ownership.owner, queue: s.queue, context: s.context }));
}

export function persistPosition(deps: LocalDriverDeps): void {
  const s = get(deps);
  const track = currentTrack(s.queue);
  if (track) {
    const pos = { trackId: track.id, index: s.queue.index, positionMs: positionMs(deps), savedAt: deps.now() };
    deps.files.write(POSITION_FILE, serializePosition(pos));
  }
  const active = s.session.recorder.active;
  if (active) deps.files.write(ACTIVE_PLAY_FILE, JSON.stringify(active));
  else deps.files.remove(ACTIVE_PLAY_FILE);
}

/** Hand completed plays to the outbox. The promise keeps RNTP's wakelock while appending. */
async function flushRecords(deps: LocalDriverDeps): Promise<void> {
  const { session, records } = drainRecords(get(deps).session);
  if (records.length === 0) return;
  patch(deps, { session });
  persistPosition(deps);
  await Promise.all(records.map((r) => deps.enqueueCommand('play.record', toPayload(r), ['play'])));
}

// ── native window ────────────────────────────────────────────────────────

const itemFor = (deps: LocalDriverDeps, generation: number, entry: WindowEntry): { item: MediaItem; source: PlaybackSource } => {
  const source = deps.resolve(entry.track);
  return { item: toMediaItem(generation, entry, source.url), source };
};

const withSources = (deps: LocalDriverDeps, built: readonly { item: MediaItem; source: PlaybackSource }[], keep: readonly string[]): void => {
  const kept = Object.fromEntries(Object.entries(get(deps).runtime.sources).filter(([id]) => keep.includes(id)));
  const added = Object.fromEntries(built.map((b) => [b.item.mediaId ?? '', b.source]));
  patchRuntime(deps, { sources: { ...kept, ...added } });
};

/** Keep current + next two queued natively; drop items behind the current one. */
export function topUp(deps: LocalDriverDeps): void {
  const s = get(deps);
  const gen = s.ownership.generation;
  const plan = planTopUp(s.queue, gen, nativeIds(deps), activeIndex(deps));
  if (plan.removeAfter) deps.rntp.removeMediaItems(plan.removeAfter[0], plan.removeAfter[1]);
  const built = plan.add.map((e) => itemFor(deps, gen, e));
  if (built.length > 0) deps.rntp.addMediaItems(built.map((b) => b.item));
  if (plan.trimBefore > 0) deps.rntp.removeMediaItems(0, plan.trimBefore);
  withSources(deps, built, nativeIds(deps));
}

const playInfo = (deps: LocalDriverDeps, itemId: string, track: Track): PlayInfo => {
  const source = get(deps).runtime.sources[itemId];
  const playlistId = get(deps).context?.playlist_id ?? null;
  return { trackId: track.id, sourceType: source?.kind === 'local' ? 'local_file' : 'stream', playlistId };
};

/** Note the native current item for play recording. */
function observeCurrent(deps: LocalDriverDeps, itemId: string, reason: EndReason, playing: boolean): void {
  const track = currentTrack(get(deps).queue);
  if (!track) return;
  const item = { itemId, info: playInfo(deps, itemId, track) };
  const ctx = { at: deps.now(), reason, playing, newId: deps.newId };
  patch(deps, { session: observeItem(get(deps).session, item, ctx) });
  patchRuntime(deps, { pendingReason: null });
}

/** Replace the native queue with the window around the current track. */
export function loadWindow(deps: LocalDriverDeps, opts: { play: boolean; positionMs: number }): void {
  const s = get(deps);
  const gen = s.ownership.generation;
  const built = windowEntries(s.queue).map((e) => itemFor(deps, gen, e));
  if (built.length === 0) return;
  deps.rntp.setRepeatMode(s.queue.repeat === 'one' ? RepeatMode.One : RepeatMode.Off);
  deps.rntp.setMediaItems(built.map((b) => b.item), 0);
  if (opts.positionMs > 1000) deps.rntp.seekTo(opts.positionMs / 1000);
  if (opts.play) deps.rntp.play();
  else deps.rntp.pause();
  withSources(deps, built, []);
  patch(deps, { isPlaying: opts.play, error: null });
  observeCurrent(deps, built[0]?.item.mediaId ?? '', s.runtime.pendingReason ?? 'new_play', opts.play);
}

// ── queue steps ──────────────────────────────────────────────────────────

/** True when the native item at `offset` from the active one is exactly the step's target. */
const nativeAt = (deps: LocalDriverDeps, queue: LocalQueue, offset: 0 | 1): boolean => {
  const track = currentTrack(queue);
  if (!track) return false;
  const id = entryId(get(deps).ownership.generation, { index: queue.index, track });
  return nativeIds(deps)[activeIndex(deps) + offset] === id;
};

/** Skip to the step's track: already playing (raced a transition), queued next, or reload. */
function playStepTarget(deps: LocalDriverDeps, queue: LocalQueue): void {
  if (nativeAt(deps, queue, 0)) observeCurrent(deps, activeId(deps) ?? '', get(deps).runtime.pendingReason ?? 'skip', get(deps).isPlaying);
  else if (nativeAt(deps, queue, 1)) deps.rntp.skipToNext();
  else loadWindow(deps, { play: true, positionMs: 0 });
}

function stopPlayback(deps: LocalDriverDeps, reason: EndReason): void {
  deps.rntp.pause();
  patch(deps, { isPlaying: false, session: observeStop(get(deps).session, deps.now(), reason) });
  persistQueue(deps);
  persistPosition(deps);
}

export async function applyStep(deps: LocalDriverDeps, step: QueueStep, reason: EndReason): Promise<void> {
  patch(deps, { queue: step.queue });
  patchRuntime(deps, { pendingReason: reason });
  const effect = step.effect.type;
  if (effect === 'play') playStepTarget(deps, step.queue);
  else if (effect === 'restart') seekLocal(deps, 0);
  else if (effect === 'stop') stopPlayback(deps, reason);
  if (effect !== 'play') patchRuntime(deps, { pendingReason: null });
  persistQueue(deps);
  await flushRecords(deps);
}

// ── transport (UI + remote handlers) ─────────────────────────────────────

export const localNext = (deps: LocalDriverDeps): Promise<void> =>
  applyStep(deps, nextStep(get(deps).queue, 'user'), 'skip');

export const localPrev = (deps: LocalDriverDeps): Promise<void> =>
  applyStep(deps, prevStep(get(deps).queue, positionMs(deps)), 'prev');

export const localJumpTo = (deps: LocalDriverDeps, index: number): Promise<void> =>
  applyStep(deps, jumpTo(get(deps).queue, index), 'skip');

export function localPlay(deps: LocalDriverDeps): void {
  if (get(deps).queue.ended) {
    void applyStep(deps, jumpTo(get(deps).queue, 0), 'new_play');
    return;
  }
  deps.rntp.play();
  patch(deps, { isPlaying: true });
}

export function localPause(deps: LocalDriverDeps): void {
  deps.rntp.pause();
  patch(deps, { isPlaying: false });
  persistPosition(deps);
}

export function seekLocal(deps: LocalDriverDeps, ms: number): void {
  deps.rntp.seekTo(Math.max(0, ms) / 1000);
  patch(deps, { session: observePosition(get(deps).session, 'seeked', deps.now(), Math.max(0, ms)) });
  persistPosition(deps);
}

/** Shuffle on: reshuffle what's after the current track. Off: keep the order. */
export function toggleLocalShuffle(deps: LocalDriverDeps): void {
  const { queue } = get(deps);
  const upTo = queue.tracks.slice(0, queue.index + 1);
  const rest = queue.tracks.slice(queue.index + 1);
  const tracks = queue.shuffled ? queue.tracks : [...upTo, ...shuffleTracks(rest, deps.rng)];
  patch(deps, { queue: { ...queue, tracks, shuffled: !queue.shuffled } });
  topUp(deps);
  persistQueue(deps);
}

/** Swap the upcoming tracks for `pool` without touching the current one (organizer). */
export function replaceUpcoming(deps: LocalDriverDeps, pool: readonly Track[]): void {
  if (!isLocal(deps)) return;
  patch(deps, { queue: syncUpcoming(get(deps).queue, pool) });
  topUp(deps);
  persistQueue(deps);
}

// ── native events ────────────────────────────────────────────────────────

const transitionReason = (reason: MediaItemTransitionReason, pending: EndReason | null): EndReason => {
  if (pending) return pending;
  if (reason === 'auto') return 'completed';
  return reason === 'seek' ? 'skip' : 'new_play';
};

function onRepeat(deps: LocalDriverDeps, mediaId: string): void {
  const track = currentTrack(get(deps).queue);
  if (!track || mediaId !== get(deps).session.itemId) return;
  patch(deps, { session: observeRepeat(get(deps).session, playInfo(deps, mediaId, track), deps.now(), deps.newId) });
}

export async function onTransition(deps: LocalDriverDeps, mediaId: string | null, reason: MediaItemTransitionReason): Promise<void> {
  if (!isLocal(deps) || !mediaId) return;
  if (reason === 'repeat') {
    onRepeat(deps, mediaId);
    return flushRecords(deps);
  }
  const s = get(deps);
  const followed = followNative(s.queue, s.ownership.generation, mediaId);
  if (!followed) return; // stale generation or a server item
  patch(deps, { queue: followed });
  topUp(deps);
  observeCurrent(deps, mediaId, transitionReason(reason, s.runtime.pendingReason), get(deps).isPlaying);
  persistQueue(deps);
  persistPosition(deps);
  await flushRecords(deps);
}

/** The native queue ran out (JS couldn't top up, or the end of the queue). */
async function onEnded(deps: LocalDriverDeps): Promise<void> {
  const s = get(deps);
  const synced = followNative(s.queue, s.ownership.generation, activeId(deps)) ?? s.queue;
  await applyStep(deps, nextStep(synced, 'ended'), 'completed');
}

function onPlaying(deps: LocalDriverDeps, playing: boolean): void {
  const session = observePlaying(get(deps).session, playing, deps.now(), deps.newId);
  patch(deps, { isPlaying: playing, session });
  if (playing) patch(deps, { error: null });
  persistPosition(deps);
}

function onProgress(deps: LocalDriverDeps, positionSec: number): void {
  const session = observePosition(get(deps).session, 'checkpoint', deps.now(), Math.round(positionSec * 1000));
  patch(deps, { session });
  persistPosition(deps);
}

/** A local file failed: stream it once if the server is up, else skip. */
function retryAsStream(deps: LocalDriverDeps, itemId: string, source: PlaybackSource): boolean {
  if (source.kind !== 'local' || !deps.isApiReachable() || get(deps).runtime.retriedItemId === itemId) return false;
  const track = currentTrack(get(deps).queue);
  if (!track) return false;
  const stream = deps.streamSource(track.id);
  const entry = { index: get(deps).queue.index, track };
  deps.rntp.replaceMediaItem(activeIndex(deps), toMediaItem(get(deps).ownership.generation, entry, stream.url));
  deps.rntp.play();
  patchRuntime(deps, { retriedItemId: itemId, sources: { ...get(deps).runtime.sources, [itemId]: stream } });
  return true;
}

async function onError(deps: LocalDriverDeps): Promise<void> {
  const itemId = activeId(deps);
  const source = itemId ? get(deps).runtime.sources[itemId] : undefined;
  if (source?.relpath) deps.dropLocalFile(source.relpath);
  if (itemId && source && retryAsStream(deps, itemId, source)) return;
  const errors = get(deps).runtime.consecutiveErrors + 1;
  patchRuntime(deps, { consecutiveErrors: errors });
  if (errors >= MAX_CONSECUTIVE_ERRORS) {
    patch(deps, { error: OFFLINE_BREAKER_MESSAGE });
    stopPlayback(deps, 'error');
    return flushRecords(deps);
  }
  await applyStep(deps, nextStep(get(deps).queue, 'user'), 'error');
}

function onState(deps: LocalDriverDeps, state: PlaybackState): Promise<void> {
  if (state === PlaybackState.Ended) return onEnded(deps);
  if (state === PlaybackState.Ready) patchRuntime(deps, { consecutiveErrors: 0 });
  return Promise.resolve();
}

/**
 * One entry point for every native event in local mode. Callers route here
 * only while local owns playback; the check is repeated so a late delivery
 * after a handback is a no-op.
 */
export function handleLocalEvent(deps: LocalDriverDeps, event: BackgroundEvent): Promise<void> {
  if (!isLocal(deps)) return Promise.resolve();
  switch (event.type) {
    case Event.MediaItemTransition: return onTransition(deps, event.item?.mediaId ?? null, event.reason);
    case Event.IsPlayingChanged: onPlaying(deps, event.playing); return Promise.resolve();
    case Event.PlaybackStateChanged: return onState(deps, event.state);
    case Event.PlaybackError: return onError(deps);
    case Event.PlaybackProgressUpdated: onProgress(deps, event.position); return Promise.resolve();
    default: return Promise.resolve();
  }
}

// ── ownership switches ───────────────────────────────────────────────────

export interface StartLocalInput {
  readonly tracks: readonly Track[];
  readonly startTrackId: number | null;
  readonly shuffle: boolean;
  readonly context: PlayContext | null;
}

/** Start a new local queue (playlist started offline). Bumps the generation. */
export async function startLocal(deps: LocalDriverDeps, input: StartLocalInput): Promise<void> {
  const queue = buildQueue(input.tracks, { shuffle: input.shuffle, startTrackId: input.startTrackId }, deps.rng);
  if (queue.tracks.length === 0) return;
  const s = get(deps);
  const session = observeStop(s.session, deps.now(), 'new_play');
  patch(deps, { ownership: switchOwner(s.ownership, 'local'), queue, context: input.context, session, error: null });
  patchRuntime(deps, { pendingReason: null, retriedItemId: null, consecutiveErrors: 0 });
  loadWindow(deps, { play: true, positionMs: 0 });
  persistQueue(deps);
  await flushRecords(deps);
}

/**
 * Server became unreachable mid-play: keep the native item playing, queue
 * the rest locally. Returns false when there was nothing to take over.
 */
export function takeOver(deps: LocalDriverDeps, input: TakeoverInput, context: PlayContext | null): boolean {
  const queue = buildTakeoverQueue(input, deps.rng);
  if (!queue) return false;
  const s = get(deps);
  const session = adoptItem(s.session, activeId(deps), deps.now());
  const isPlaying = deps.rntp.isPlaying();
  patch(deps, { ownership: switchOwner(s.ownership, 'local'), queue, context, session, isPlaying, error: null });
  patchRuntime(deps, { pendingReason: null, retriedItemId: null, consecutiveErrors: 0, sources: {} });
  topUp(deps);
  persistQueue(deps);
  persistPosition(deps);
  return true;
}

export interface Handback {
  readonly track: Track;
  readonly positionMs: number;
  readonly context: PlayContext | null;
  readonly isPlaying: boolean;
}

/** What "Resume on server" sends. Null when the local queue is empty. */
export function handbackSnapshot(deps: LocalDriverDeps): Handback | null {
  const s = get(deps);
  const track = currentTrack(s.queue);
  return track ? { track, positionMs: positionMs(deps), context: s.context, isPlaying: s.isPlaying } : null;
}

/**
 * Give playback back to the server: close the local play, drop the queued
 * local items (the current one keeps playing until the server driver takes
 * it), switch owner. Bumps the generation.
 */
export async function releaseToServer(deps: LocalDriverDeps): Promise<void> {
  const s = get(deps);
  const ids = nativeIds(deps);
  const after = activeIndex(deps) + 1;
  if (after < ids.length) deps.rntp.removeMediaItems(after, ids.length);
  const session = observeStop(s.session, deps.now(), 'stop');
  patch(deps, { ownership: switchOwner(s.ownership, 'server'), session, isPlaying: false });
  persistQueue(deps);
  persistPosition(deps);
  await flushRecords(deps);
}

/**
 * A play that was active when the process died ends at its last checkpoint.
 * Best effort: a failed enqueue keeps the checkpoint file (the next cold
 * start retries unless a new play overwrites it) and never blocks the
 * queue restore.
 */
async function recoverActivePlay(deps: LocalDriverDeps): Promise<void> {
  const record = recoverAfterCrash(parseActivePlay(await deps.files.read(ACTIVE_PLAY_FILE)));
  if (record) {
    try {
      await deps.enqueueCommand('play.record', toPayload(record), ['play']);
    } catch {
      return;
    }
  }
  deps.files.remove(ACTIVE_PLAY_FILE);
}

/**
 * Cold start: close a crashed play, then resume a local queue (paused, at
 * the checkpointed position) if local owned playback when the app died.
 */
export async function restoreLocal(deps: LocalDriverDeps): Promise<void> {
  await recoverActivePlay(deps);
  const player = parsePlayer(await deps.files.read(QUEUE_FILE));
  if (!player || player.owner !== 'local' || player.queue.tracks.length === 0) {
    patch(deps, { restored: true });
    return;
  }
  const { queue, positionMs: pos } = restorePosition(player.queue, parsePosition(await deps.files.read(POSITION_FILE)));
  const ownership = switchOwner(get(deps).ownership, 'local');
  patch(deps, { ownership, queue, context: player.context, restored: true });
  loadWindow(deps, { play: false, positionMs: pos });
}
