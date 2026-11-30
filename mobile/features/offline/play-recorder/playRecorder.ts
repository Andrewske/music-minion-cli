/**
 * Turns local player events into completed play records for `play.record`
 * (offline plan, Phase 3). `listenedMs` counts wall time spent actually
 * playing: paused and buffering time never accrue, and a seek moves the
 * playhead without adding time.
 */

/** Server reasons (`skip`, `completed`, `new_play`, `prev`) plus local ones. */
export type EndReason = 'completed' | 'skip' | 'prev' | 'new_play' | 'stop' | 'error' | 'interrupted';

export interface PlayContext {
  readonly id: string;
  readonly trackId: number;
  readonly sourceType: string;
  readonly playlistId: number | null;
}

/** All `at` values are epoch milliseconds. */
export type PlayerEvent =
  | ({ readonly type: 'started'; readonly at: number } & PlayContext)
  | { readonly type: 'paused'; readonly at: number }
  | { readonly type: 'resumed'; readonly at: number }
  | { readonly type: 'buffering'; readonly at: number }
  | { readonly type: 'seeked'; readonly at: number; readonly positionMs: number }
  | { readonly type: 'checkpoint'; readonly at: number; readonly positionMs: number }
  | { readonly type: 'ended'; readonly at: number; readonly reason: EndReason }
  | { readonly type: 'interrupted'; readonly at: number };

export type ActiveStatus = 'playing' | 'paused' | 'buffering';

/** The in-progress play. Persisted at every checkpoint for crash recovery. */
export interface ActivePlay extends PlayContext {
  readonly startedAt: number;
  readonly status: ActiveStatus;
  /** Accrued listening time up to `accruedUntil`. */
  readonly listenedMs: number;
  /**
   * Last event or checkpoint time; `listenedMs` is exact up to here. A crash
   * recovery ends the play at this moment.
   */
  readonly accruedUntil: number;
  readonly positionMs: number;
}

export interface PlayRecord {
  readonly id: string;
  readonly trackId: number;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string;
  readonly listenedMs: number;
  readonly endReason: EndReason;
  readonly sourceType: string;
  readonly playlistId: number | null;
}

export interface RecorderState {
  readonly active: ActivePlay | null;
  /** Completed plays not yet handed to the outbox. */
  readonly completed: readonly PlayRecord[];
}

export const INITIAL_RECORDER: RecorderState = { active: null, completed: [] };

/** Fold time since `accruedUntil` into `listenedMs` (only while playing; never backwards). */
const accrue = (play: ActivePlay, at: number): ActivePlay => {
  const until = Math.max(at, play.accruedUntil);
  const gained = play.status === 'playing' ? until - play.accruedUntil : 0;
  return { ...play, listenedMs: play.listenedMs + gained, accruedUntil: until };
};

const toRecord = (play: ActivePlay, endedAt: number, reason: EndReason): PlayRecord => ({
  id: play.id,
  trackId: play.trackId,
  startedAtUtc: new Date(play.startedAt).toISOString(),
  endedAtUtc: new Date(Math.max(endedAt, play.startedAt)).toISOString(),
  listenedMs: Math.round(play.listenedMs),
  endReason: reason,
  sourceType: play.sourceType,
  playlistId: play.playlistId,
});

const close = (state: RecorderState, at: number, reason: EndReason): RecorderState => {
  if (!state.active) return state;
  const play = accrue(state.active, at);
  return { active: null, completed: [...state.completed, toRecord(play, play.accruedUntil, reason)] };
};

const start = (state: RecorderState, e: Extract<PlayerEvent, { type: 'started' }>): RecorderState => {
  const closed = close(state, e.at, 'new_play');
  const play: ActivePlay = {
    id: e.id,
    trackId: e.trackId,
    sourceType: e.sourceType,
    playlistId: e.playlistId,
    startedAt: e.at,
    status: 'playing',
    listenedMs: 0,
    accruedUntil: e.at,
    positionMs: 0,
  };
  return { ...closed, active: play };
};

const withActive = (state: RecorderState, update: (play: ActivePlay) => ActivePlay): RecorderState =>
  state.active ? { ...state, active: update(state.active) } : state;

const setStatus = (status: ActiveStatus, at: number) => (play: ActivePlay): ActivePlay => ({
  ...accrue(play, at),
  status,
});

/** Seek or checkpoint: accrue, then note the playhead. */
const atPosition = (at: number, positionMs: number) => (play: ActivePlay): ActivePlay => ({
  ...accrue(play, at),
  positionMs,
});

export const reducePlayerEvent = (state: RecorderState, event: PlayerEvent): RecorderState => {
  switch (event.type) {
    case 'started': return start(state, event);
    case 'paused': return withActive(state, setStatus('paused', event.at));
    case 'buffering': return withActive(state, setStatus('buffering', event.at));
    case 'resumed': return withActive(state, setStatus('playing', event.at));
    case 'seeked': return withActive(state, atPosition(event.at, event.positionMs));
    case 'checkpoint': return withActive(state, atPosition(event.at, event.positionMs));
    case 'ended': return close(state, event.at, event.reason);
    case 'interrupted': return close(state, event.at, 'interrupted');
  }
};

export const reducePlayerEvents = (state: RecorderState, events: readonly PlayerEvent[]): RecorderState =>
  events.reduce(reducePlayerEvent, state);

/** Hand completed records to the outbox and clear them from the state. */
export const takeCompleted = (state: RecorderState): { state: RecorderState; records: readonly PlayRecord[] } => ({
  state: { ...state, completed: [] },
  records: state.completed,
});

/**
 * After process death: the persisted active play (saved after each checkpoint)
 * ends at its last checkpoint. Time after that is unknown and not counted.
 */
export const recoverAfterCrash = (persisted: ActivePlay | null): PlayRecord | null =>
  persisted ? toRecord(persisted, persisted.accruedUntil, 'interrupted') : null;
