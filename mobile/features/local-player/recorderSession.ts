/**
 * Drives the play-recorder reducer from local-mode RNTP observations
 * (offline plan Phase 3, play recording). Pure: callers hand completed
 * records to the outbox and persist `recorder.active` for crash recovery.
 *
 * Ownership rule: a play is recorded by whoever owned playback when it
 * started. The item playing at takeover was started by the server, so it is
 * tracked as `itemId` with nothing active and never recorded here.
 */
import { reducePlayerEvent, takeCompleted, INITIAL_RECORDER } from '../offline/play-recorder/playRecorder';
import type { EndReason, PlayContext, PlayerEvent, PlayRecord, RecorderState } from '../offline/play-recorder/playRecorder';

export type PlayInfo = Omit<PlayContext, 'id'>;

export interface RecorderSession {
  readonly recorder: RecorderState;
  /** Native media id of the item the session last saw as current. */
  readonly itemId: string | null;
  /** Current item that hasn't started playing yet (loaded paused). */
  readonly pending: PlayInfo | null;
}

export const INITIAL_SESSION: RecorderSession = { recorder: INITIAL_RECORDER, itemId: null, pending: null };

const reduce = (s: RecorderSession, event: PlayerEvent): RecorderSession => ({
  ...s,
  recorder: reducePlayerEvent(s.recorder, event),
});

const endActive = (s: RecorderSession, at: number, reason: EndReason): RecorderSession =>
  s.recorder.active ? reduce(s, { type: 'ended', at, reason }) : s;

const startPlay = (s: RecorderSession, info: PlayInfo, at: number, id: string): RecorderSession =>
  reduce({ ...s, pending: null }, { type: 'started', at, id, ...info });

export interface ItemObservation {
  readonly itemId: string;
  readonly info: PlayInfo;
}

/** The native current item changed (or was loaded). Same item = no-op. */
export const observeItem = (
  s: RecorderSession,
  item: ItemObservation,
  ctx: { at: number; reason: EndReason; playing: boolean; newId: () => string },
): RecorderSession => {
  if (item.itemId === s.itemId) return s;
  const ended = { ...endActive(s, ctx.at, ctx.reason), itemId: item.itemId };
  return ctx.playing ? startPlay(ended, item.info, ctx.at, ctx.newId()) : { ...ended, pending: item.info };
};

/** Repeat-one loop: the same item finished and started again. */
export const observeRepeat = (s: RecorderSession, info: PlayInfo, at: number, newId: () => string): RecorderSession =>
  startPlay(endActive(s, at, 'completed'), info, at, newId());

/** Adopt an item without recording it (server-started play at takeover). */
export const adoptItem = (s: RecorderSession, itemId: string | null, at: number): RecorderSession => ({
  ...endActive(s, at, 'stop'),
  itemId,
  pending: null,
});

export const observePlaying = (s: RecorderSession, playing: boolean, at: number, newId: () => string): RecorderSession => {
  if (playing && s.pending) return startPlay(s, s.pending, at, newId());
  if (!s.recorder.active) return s;
  return reduce(s, { type: playing ? 'resumed' : 'paused', at });
};

export const observePosition = (s: RecorderSession, kind: 'seeked' | 'checkpoint', at: number, positionMs: number): RecorderSession =>
  s.recorder.active ? reduce(s, { type: kind, at, positionMs }) : s;

/** Playback stopped for good (queue end, handback): close the play. */
export const observeStop = (s: RecorderSession, at: number, reason: EndReason): RecorderSession => ({
  ...endActive(s, at, reason),
  itemId: null,
  pending: null,
});

export const drainRecords = (s: RecorderSession): { session: RecorderSession; records: readonly PlayRecord[] } => {
  const { state, records } = takeCompleted(s.recorder);
  return { session: { ...s, recorder: state }, records };
};

/** `play.record` payload (PR #136); the outbox entry id is the receipt key. */
export interface PlayRecordPayload {
  readonly trackId: number;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string;
  readonly listenedMs: number;
  readonly endReason: EndReason;
  readonly sourceType: string;
  readonly playlistId: number | null;
}

export const toPayload = (r: PlayRecord): PlayRecordPayload => ({
  trackId: r.trackId,
  startedAtUtc: r.startedAtUtc,
  endedAtUtc: r.endedAtUtc,
  listenedMs: r.listenedMs,
  endReason: r.endReason,
  sourceType: r.sourceType,
  playlistId: r.playlistId !== null && r.playlistId > 0 ? r.playlistId : null,
});
