/**
 * Drives the play-recorder reducer from local-mode RNTP observations
 * (offline plan Phase 3, play recording). Pure: callers hand completed
 * records to the outbox and persist `recorder.active` for crash recovery.
 *
 * Ownership rule: a play is recorded by whoever owned playback when it
 * started. The item playing at takeover was started by the server, so it is
 * tracked as `itemId` with nothing active and never recorded here.
 */
import { reducePlayerEvent, INITIAL_RECORDER } from '../offline/play-recorder/playRecorder';
import type {
  ActivePlay, EndReason, PlayContext, PlayerEvent, PlayRecord, RecorderState, Stamp,
} from '../offline/play-recorder/playRecorder';

export type PlayInfo = Omit<PlayContext, 'id'>;

export interface RecorderSession {
  /**
   * `recorder.completed` holds every finished play that has not yet been
   * appended to the outbox; it is persisted with the active play and only
   * shrinks once an append resolves (see playDelivery.ts).
   */
  readonly recorder: RecorderState;
  /** Native media id of the item the session last saw as current. */
  readonly itemId: string | null;
  /** Current item that hasn't confirmed native playback yet (loading, or loaded paused). */
  readonly pending: PlayInfo | null;
}

export const INITIAL_SESSION: RecorderSession = { recorder: INITIAL_RECORDER, itemId: null, pending: null };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type EventBody = DistributiveOmit<PlayerEvent, 'at' | 'mono'>;

const reduce = (s: RecorderSession, stamp: Stamp, body: EventBody): RecorderSession => ({
  ...s,
  recorder: reducePlayerEvent(s.recorder, { ...stamp, ...body } as PlayerEvent),
});

const endActive = (s: RecorderSession, stamp: Stamp, reason: EndReason): RecorderSession =>
  s.recorder.active ? reduce(s, stamp, { type: 'ended', reason }) : s;

const startPlay = (s: RecorderSession, info: PlayInfo, stamp: Stamp, id: string): RecorderSession =>
  reduce({ ...s, pending: null }, stamp, { type: 'started', id, ...info });

export interface ItemObservation {
  readonly itemId: string;
  readonly info: PlayInfo;
}

export interface ObserveContext {
  readonly stamp: Stamp;
  readonly reason: EndReason;
  /** The native player confirmed it is playing THIS item right now. */
  readonly playing: boolean;
  readonly newId: () => string;
}

/** The native current item changed (or was loaded). Same item = no-op. */
export const observeItem = (s: RecorderSession, item: ItemObservation, ctx: ObserveContext): RecorderSession => {
  if (item.itemId === s.itemId) return s;
  const ended = { ...endActive(s, ctx.stamp, ctx.reason), itemId: item.itemId };
  return ctx.playing ? startPlay(ended, item.info, ctx.stamp, ctx.newId()) : { ...ended, pending: item.info };
};

/** Repeat-one loop: the same item finished and started again. */
export const observeRepeat = (s: RecorderSession, info: PlayInfo, stamp: Stamp, newId: () => string): RecorderSession =>
  startPlay(endActive(s, stamp, 'completed'), info, stamp, newId());

/** Adopt an item without recording it (server-started play at takeover). */
export const adoptItem = (s: RecorderSession, itemId: string | null, stamp: Stamp): RecorderSession => ({
  ...endActive(s, stamp, 'stop'),
  itemId,
  pending: null,
});

/**
 * Native isPlaying changed. `itemId` is the native active item at that moment:
 * a pending play starts only when the native player plays the item the
 * session is tracking (not an older or newer one whose transition JS hasn't
 * processed yet), so load and buffering time before the first frame never accrue.
 */
export const observePlaying = (
  s: RecorderSession, playing: boolean, itemId: string | null, stamp: Stamp, newId: () => string,
): RecorderSession => {
  if (playing && s.pending) return itemId === s.itemId ? startPlay(s, s.pending, stamp, newId()) : s;
  if (!s.recorder.active) return s;
  return reduce(s, stamp, { type: playing ? 'resumed' : 'paused' });
};

export const observePosition = (s: RecorderSession, kind: 'seeked' | 'checkpoint', stamp: Stamp, positionMs: number): RecorderSession =>
  s.recorder.active ? reduce(s, stamp, { type: kind, positionMs }) : s;

/** Playback stopped for good (queue end, handback): close the play. */
export const observeStop = (s: RecorderSession, stamp: Stamp, reason: EndReason): RecorderSession => ({
  ...endActive(s, stamp, reason),
  itemId: null,
  pending: null,
});

/** The outbox holds `id` now: forget it. */
export const dropDelivered = (s: RecorderSession, id: string): RecorderSession => ({
  ...s,
  recorder: { ...s.recorder, completed: s.recorder.completed.filter((r) => r.id !== id) },
});

/** Merge plays restored from the checkpoint (by id; restored first). */
export const withRestored = (
  s: RecorderSession, restored: readonly PlayRecord[], active: ActivePlay | null, itemId: string | null,
): RecorderSession => {
  const known = new Set(restored.map((r) => r.id));
  const completed = [...restored, ...s.recorder.completed.filter((r) => !known.has(r.id))];
  return { ...s, itemId, pending: null, recorder: { active, completed } };
};

/** `play.record` payload (PR #136); the outbox entry id is the receipt key. */
export interface PlayRecordPayload {
  /** The play id: the server imports each play once, forever (radio_history.client_play_id). */
  readonly playId: string;
  readonly trackId: number;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string;
  readonly listenedMs: number;
  readonly endReason: EndReason;
  readonly sourceType: string;
  readonly playlistId: number | null;
}

export const toPayload = (r: PlayRecord): PlayRecordPayload => ({
  playId: r.id,
  trackId: r.trackId,
  startedAtUtc: r.startedAtUtc,
  endedAtUtc: r.endedAtUtc,
  listenedMs: r.listenedMs,
  endReason: r.endReason,
  sourceType: r.sourceType,
  playlistId: r.playlistId !== null && r.playlistId > 0 ? r.playlistId : null,
});
