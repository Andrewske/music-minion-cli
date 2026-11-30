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
import { EMPTY_QUEUE, buildQueue, currentTrack, next as nextStep, prev as prevStep, jumpTo, shuffleTracks, syncUpcoming } from '../offline/local-queue/localQueue';
import type { LocalQueue, QueueStep } from '../offline/local-queue/localQueue';
import type { EndReason } from '../offline/play-recorder/playRecorder';
import type { PlaybackSource } from '../local-library/resolver';
import { switchOwner } from './ownership';
import { entryId, followNative, planTopUp, toMediaItem, windowEntries } from './nativeWindow';
import type { WindowEntry } from './nativeWindow';
import { buildTakeoverQueue } from './takeover';
import type { TakeoverInput } from './takeover';
import { adoptItem, observeItem, observePlaying, observePosition, observeRepeat, observeStop } from './recorderSession';
import type { PlayInfo } from './recorderSession';
import {
  ACTIVE_PLAY_FILE, POSITION_FILE, QUEUE_FILE, parseCheckpoint, parsePlayer, parsePosition, restorePosition,
  serializePlayer, serializePosition,
} from './persistence';
import type { PersistedPlayer, PersistedPosition, PlayCheckpoint, TakeoverMark } from './persistence';
import {
  activeId, activeIndex, bumpTransport, get, isLocal, nativeIds, patch, patchRuntime, positionMs, stampOf,
} from './driverCore';
import type { LocalDriverDeps } from './driverCore';
import { deliverPlays, persistCheckpoint, restorePlays } from './playDelivery';

export type { LocalDriverDeps, RntpPort } from './driverCore';
export { deliverPlays } from './playDelivery';

/** Consecutive load failures before local playback gives up (no runaway walk). */
export const MAX_CONSECUTIVE_ERRORS = 5;
export const OFFLINE_BREAKER_MESSAGE = 'Several tracks in a row failed to play. Check the local music folder.';
export const FOREIGN_QUEUE_MESSAGE = 'This queue belongs to another server, so it was cleared. Start something to play here.';
export const CONNECTION_FAILED_MESSAGE = 'The player lost its connection to the playback service. Restart the app to play.';

// ── persistence ──────────────────────────────────────────────────────────

export function persistQueue(deps: LocalDriverDeps): void {
  const s = get(deps);
  const player = { ...s.ownership, queue: s.queue, context: s.context, takeover: s.takeover, serverId: s.queueServerId };
  deps.files.write(QUEUE_FILE, serializePlayer(player));
}

export function persistPosition(deps: LocalDriverDeps): void {
  const s = get(deps);
  const track = currentTrack(s.queue);
  if (track) {
    const pos = { trackId: track.id, index: s.queue.index, positionMs: positionMs(deps), savedAt: deps.now() };
    deps.files.write(POSITION_FILE, serializePosition(pos));
  }
  persistCheckpoint(deps);
}

/** Hand completed plays to the outbox. The promise keeps RNTP's wakelock while appending. */
const flushRecords = (deps: LocalDriverDeps): Promise<void> => deliverPlays(deps);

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
  const sourceType = source?.kind === 'local' ? 'local_file' : 'stream';
  // The queue's server, not whatever is known now: after a switch (or before
  // a headless runtime hydrated) the known id says nothing about these track ids.
  return { trackId: track.id, sourceType, playlistId, serverId: get(deps).queueServerId ?? deps.serverId() };
};

// ── server identity ──────────────────────────────────────────────────────

/** True when the local queue's track ids belong to another server than the known one. */
const isForeignQueue = (deps: LocalDriverDeps): boolean => {
  const queueServer = get(deps).queueServerId;
  const known = deps.serverId();
  return isLocal(deps) && queueServer !== null && known !== null && queueServer !== known;
};

/** Stop and clear a foreign queue; its finished plays keep their own server stamp. */
function dropForeignQueue(deps: LocalDriverDeps): void {
  deps.rntp.pause();
  const s = get(deps);
  const session = observeStop(s.session, stampOf(deps), 'stop');
  patch(deps, {
    ownership: switchOwner(s.ownership, 'local'), queue: EMPTY_QUEUE, context: null, takeover: null, queueServerId: null,
    session, isPlaying: false, error: FOREIGN_QUEUE_MESSAGE,
  });
  persistQueue(deps);
  persistPosition(deps);
}

/**
 * Never play or record a queue built for another server (numeric track ids
 * mean nothing on another DB). Returns true when the queue was dropped.
 */
export function enforceQueueServer(deps: LocalDriverDeps): boolean {
  if (!isForeignQueue(deps)) return false;
  dropForeignQueue(deps);
  void flushRecords(deps);
  return true;
}

/** The native player is playing `itemId` right now (not loading it, not another item). */
const nativePlays = (deps: LocalDriverDeps, itemId: string): boolean =>
  deps.rntp.isPlaying() && activeId(deps) === itemId;

/**
 * Note the native current item for play recording. The play starts now only
 * if native playback of this item is confirmed; otherwise it starts on the
 * IsPlayingChanged that confirms it (load time never counts).
 */
function observeCurrent(deps: LocalDriverDeps, itemId: string, reason: EndReason): void {
  const track = currentTrack(get(deps).queue);
  if (!track) return;
  const item = { itemId, info: playInfo(deps, itemId, track) };
  const ctx = { stamp: stampOf(deps), reason, playing: nativePlays(deps, itemId), newId: deps.newId };
  patch(deps, { session: observeItem(get(deps).session, item, ctx) });
  patchRuntime(deps, { pendingReason: null, endedFor: null });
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
  observeCurrent(deps, built[0]?.item.mediaId ?? '', s.runtime.pendingReason ?? 'new_play');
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
  if (nativeAt(deps, queue, 0)) observeCurrent(deps, activeId(deps) ?? '', get(deps).runtime.pendingReason ?? 'skip');
  else if (nativeAt(deps, queue, 1)) deps.rntp.skipToNext();
  else loadWindow(deps, { play: true, positionMs: 0 });
}

function stopPlayback(deps: LocalDriverDeps, reason: EndReason): void {
  deps.rntp.pause();
  patch(deps, { isPlaying: false, session: observeStop(get(deps).session, stampOf(deps), reason) });
  persistQueue(deps);
  persistPosition(deps);
}

export async function applyStep(deps: LocalDriverDeps, step: QueueStep, reason: EndReason): Promise<void> {
  if (enforceQueueServer(deps)) return;
  bumpTransport(deps);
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
  if (enforceQueueServer(deps) || !currentTrack(get(deps).queue)) return;
  bumpTransport(deps);
  if (get(deps).queue.ended) {
    void applyStep(deps, jumpTo(get(deps).queue, 0), 'new_play');
    return;
  }
  deps.rntp.play();
  patch(deps, { isPlaying: true });
}

export function localPause(deps: LocalDriverDeps): void {
  bumpTransport(deps);
  deps.rntp.pause();
  patch(deps, { isPlaying: false });
  persistPosition(deps);
}

export function seekLocal(deps: LocalDriverDeps, ms: number): void {
  bumpTransport(deps);
  deps.rntp.seekTo(Math.max(0, ms) / 1000);
  patch(deps, { session: observePosition(get(deps).session, 'seeked', stampOf(deps), Math.max(0, ms)) });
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
  const info = playInfo(deps, mediaId, track);
  patch(deps, { session: observeRepeat(get(deps).session, info, stampOf(deps), deps.newId) });
}

/**
 * A native transition. Only the event naming the CURRENT native item acts:
 * an older one (two transitions before JS ran, or a late duplicate) is stale,
 * and the newest event always follows. So the cursor never moves backwards
 * and topUp() edits the window around the item it was planned for.
 */
export async function onTransition(deps: LocalDriverDeps, mediaId: string | null, reason: MediaItemTransitionReason): Promise<void> {
  if (!isLocal(deps) || !mediaId || mediaId !== activeId(deps)) return;
  if (enforceQueueServer(deps)) return;
  if (reason === 'repeat') {
    onRepeat(deps, mediaId);
    return flushRecords(deps);
  }
  const s = get(deps);
  const followed = followNative(s.queue, s.ownership.generation, mediaId);
  if (!followed) return; // stale generation or a server item
  patch(deps, { queue: followed });
  topUp(deps);
  observeCurrent(deps, mediaId, transitionReason(reason, s.runtime.pendingReason));
  persistQueue(deps);
  persistPosition(deps);
  await flushRecords(deps);
}

/**
 * Ended is valid only while the native player is still ended on the same
 * item: an Ended delivered after a new queue (or the next track) started is
 * stale. Each (generation, item) ends once.
 */
function claimEnded(deps: LocalDriverDeps): boolean {
  const id = activeId(deps);
  if (id !== null && deps.rntp.getPlaybackState() !== PlaybackState.Ended) return false;
  const key = `${get(deps).ownership.generation}:${id ?? ''}`;
  if (get(deps).runtime.endedFor === key) return false;
  patchRuntime(deps, { endedFor: key });
  return true;
}

/** The native queue ran out (JS couldn't top up, or the end of the queue). */
async function onEnded(deps: LocalDriverDeps): Promise<void> {
  if (!claimEnded(deps)) return;
  const s = get(deps);
  const synced = followNative(s.queue, s.ownership.generation, activeId(deps)) ?? s.queue;
  await applyStep(deps, nextStep(synced, 'ended'), 'completed');
}

/** Reads the native state at delivery time: a stale IsPlayingChanged can't flip it. */
function onPlaying(deps: LocalDriverDeps): void {
  const playing = deps.rntp.isPlaying();
  const session = observePlaying(get(deps).session, playing, activeId(deps), stampOf(deps), deps.newId);
  patch(deps, { isPlaying: playing, session });
  if (playing) patch(deps, { error: null });
  persistPosition(deps);
}

/** Progress events carry their media id: one for another item (stale, or not yet followed) is dropped. */
function onProgress(deps: LocalDriverDeps, mediaId: string, positionSec: number): void {
  if (mediaId !== get(deps).session.itemId) return;
  const session = observePosition(get(deps).session, 'checkpoint', stampOf(deps), Math.round(positionSec * 1000));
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

/**
 * The native player really failed on its current item: Media3 goes idle (RNTP
 * maps STATE_IDLE + playerError to 'idle'; web reports 'error') and stops.
 * PlaybackError carries no item id, so a late error for an item that is gone
 * (the next one plays fine) must not skip or evict anything.
 */
const nativeFailed = (deps: LocalDriverDeps): boolean => {
  const st = deps.rntp.getPlaybackState();
  return activeId(deps) !== null && !deps.rntp.isPlaying() && (st === PlaybackState.Idle || st === PlaybackState.Error);
};

/** The controller connection is gone: nothing is wrong with the track, so skip and evict nothing. */
function onConnectionFailed(deps: LocalDriverDeps): void {
  patch(deps, { error: CONNECTION_FAILED_MESSAGE, isPlaying: false });
  persistPosition(deps);
}

async function onError(deps: LocalDriverDeps, code: string): Promise<void> {
  if (code === 'controller-connection-failed') return onConnectionFailed(deps);
  if (!nativeFailed(deps)) return;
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
    case Event.IsPlayingChanged: onPlaying(deps); return Promise.resolve();
    case Event.PlaybackStateChanged: return onState(deps, event.state);
    case Event.PlaybackError: return onError(deps, event.code);
    case Event.PlaybackProgressUpdated: onProgress(deps, event.mediaId, event.position); return Promise.resolve();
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
  const session = observeStop(s.session, stampOf(deps), 'new_play');
  patch(deps, { ownership: switchOwner(s.ownership, 'local'), queue, context: input.context, session, error: null, queueServerId: deps.serverId() });
  patchRuntime(deps, { pendingReason: null, retriedItemId: null, consecutiveErrors: 0, endedFor: null });
  bumpTransport(deps);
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
  const session = adoptItem(s.session, activeId(deps), stampOf(deps));
  const isPlaying = deps.rntp.isPlaying();
  const takeover = { endedAtUtc: new Date(deps.now()).toISOString(), positionMs: positionMs(deps), historyId: input.serverHistoryId ?? null };
  patch(deps, {
    ownership: switchOwner(s.ownership, 'local'), queue, context, session, isPlaying, takeover, error: null, queueServerId: deps.serverId(),
  });
  patchRuntime(deps, { pendingReason: null, retriedItemId: null, consecutiveErrors: 0, sources: {}, endedFor: null });
  topUp(deps);
  persistQueue(deps);
  persistPosition(deps);
  return true;
}

/** Local transport state a handback was planned against; any change cancels it. */
export interface HandbackFence {
  readonly generation: number;
  readonly queueIndex: number;
  readonly nativeItemId: string | null;
  /** Any play/pause/seek/skip since the snapshot. */
  readonly transportSeq: number;
}

export interface Handback {
  readonly track: Track;
  readonly positionMs: number;
  readonly context: PlayContext | null;
  readonly isPlaying: boolean;
  /** The server play the phone took over from, if any. */
  readonly takeover: TakeoverMark | null;
  readonly fence: HandbackFence;
}

const fenceOf = (deps: LocalDriverDeps): HandbackFence => ({
  generation: get(deps).ownership.generation, queueIndex: get(deps).queue.index, nativeItemId: activeId(deps),
  transportSeq: get(deps).runtime.transportSeq,
});

/** False once the user (or a native transition) moved local playback after the snapshot. */
export const fenceHolds = (deps: LocalDriverDeps, fence: HandbackFence): boolean => {
  const now = fenceOf(deps);
  return isLocal(deps) && now.generation === fence.generation && now.queueIndex === fence.queueIndex &&
    now.nativeItemId === fence.nativeItemId && now.transportSeq === fence.transportSeq;
};

/** What "Resume on server" sends. Null when the queue is empty or belongs to another server. */
export function handbackSnapshot(deps: LocalDriverDeps): Handback | null {
  const s = get(deps);
  const track = currentTrack(s.queue);
  const known = deps.serverId();
  if (!track || known === null || (s.queueServerId ?? known) !== known) return null;
  return { track, positionMs: positionMs(deps), context: s.context, isPlaying: s.isPlaying, takeover: s.takeover, fence: fenceOf(deps) };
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
  const session = observeStop(s.session, stampOf(deps), 'stop');
  patch(deps, { ownership: switchOwner(s.ownership, 'server'), session, isPlaying: false, takeover: null });
  persistQueue(deps);
  persistPosition(deps);
  await flushRecords(deps);
}

interface RestoreFiles {
  readonly checkpoint: PlayCheckpoint;
  readonly player: PersistedPlayer | null;
  readonly position: PersistedPosition | null;
}

const readRestoreFiles = async (deps: LocalDriverDeps): Promise<RestoreFiles> => ({
  checkpoint: parseCheckpoint(await deps.files.read(ACTIVE_PLAY_FILE)),
  player: parsePlayer(await deps.files.read(QUEUE_FILE)),
  position: parsePosition(await deps.files.read(POSITION_FILE)),
});

/** The persisted local queue, pointed at the native item, if the native player still plays one of its slots. */
const survivingQueue = (deps: LocalDriverDeps, player: PersistedPlayer | null): LocalQueue | null =>
  player?.owner === 'local' ? followNative(player.queue, player.generation, activeId(deps)) : null;

/** JS died, the playback service didn't: adopt its queue and generation, no reload. */
function adoptNative(deps: LocalDriverDeps, player: PersistedPlayer, queue: LocalQueue): void {
  const ownership = { owner: 'local' as const, generation: player.generation };
  const isPlaying = deps.rntp.isPlaying();
  patch(deps, { ownership, queue, context: player.context, takeover: player.takeover, queueServerId: player.serverId, isPlaying });
  topUp(deps);
  observeCurrent(deps, activeId(deps) ?? '', 'interrupted');
  persistQueue(deps);
  persistPosition(deps);
}

/** Process death: load the persisted queue paused at its checkpoint, under a newer generation. */
function loadPersisted(deps: LocalDriverDeps, player: PersistedPlayer, position: PersistedPosition | null): void {
  const generation = Math.max(get(deps).ownership.generation, player.generation) + 1;
  if (player.owner !== 'local' || player.queue.tracks.length === 0) {
    patch(deps, { ownership: { owner: 'server', generation } });
    return;
  }
  const { queue, positionMs: pos } = restorePosition(player.queue, position);
  patch(deps, { ownership: { owner: 'local', generation }, queue, context: player.context, takeover: player.takeover, queueServerId: player.serverId });
  loadWindow(deps, { play: false, positionMs: pos });
}

/** A persisted local queue from another server: never loaded; a surviving native one is paused. */
function restoreForeign(deps: LocalDriverDeps, player: PersistedPlayer, surviving: boolean): void {
  if (surviving) deps.rntp.pause();
  const generation = Math.max(get(deps).ownership.generation, player.generation) + 1;
  patch(deps, {
    ownership: { owner: 'local', generation }, queue: EMPTY_QUEUE, context: null, takeover: null, queueServerId: null, isPlaying: false,
    error: FOREIGN_QUEUE_MESSAGE,
  });
  persistQueue(deps);
}

/** A queue file from before server ids (or built with none known) belongs to the known server. */
const withQueueServer = (player: PersistedPlayer | null, known: string | null): PersistedPlayer | null =>
  player && player.serverId === null ? { ...player, serverId: known } : player;

const isForeignPlayer = (player: PersistedPlayer, known: string | null): boolean =>
  player.owner === 'local' && player.serverId !== null && known !== null && player.serverId !== known;

/**
 * Cold start (or a JS runtime revived next to a live playback service):
 * restore undelivered and crashed plays into the checkpoint, then resume the
 * local queue if local owned playback. A native queue that still plays one of
 * the persisted slots is adopted as is; anything else is replaced, paused at
 * the checkpointed position. Plays are delivered separately (deliverPlays),
 * so an outbox failure never blocks the queue restore.
 */
export async function restoreLocal(deps: LocalDriverDeps): Promise<void> {
  try {
    // Native getters return startup defaults until the controller connects:
    // deciding adopt vs replace before that would replace live playback.
    const [files] = await Promise.all([readRestoreFiles(deps), deps.nativeReady().catch(() => undefined)]);
    const { checkpoint, position } = files;
    const player = withQueueServer(files.player, deps.serverId());
    const surviving = survivingQueue(deps, player);
    const foreign = player !== null && isForeignPlayer(player, deps.serverId());
    restorePlays(deps, checkpoint, surviving && !foreign ? activeId(deps) : null);
    if (player && foreign) restoreForeign(deps, player, surviving !== null);
    else if (player && surviving) adoptNative(deps, player, surviving);
    else if (player) loadPersisted(deps, player, position);
  } finally {
    patch(deps, { restored: true });
  }
}
