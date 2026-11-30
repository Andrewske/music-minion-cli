/**
 * Turns local player events into completed play records for `play.record`
 * (offline plan, Phase 3). `listenedMs` counts time spent actually playing,
 * measured on a monotonic clock (`mono`), so a wall-clock jump never adds or
 * removes listening time; the wall clock (`at`) only stamps startedAt/endedAt.
 * Paused and buffering time never accrue, and a seek moves the playhead
 * without adding time.
 */

/** Server reasons (`skip`, `completed`, `new_play`, `prev`) plus local ones. */
export type EndReason = 'completed' | 'skip' | 'prev' | 'new_play' | 'stop' | 'error' | 'interrupted';

export interface PlayContext {
  readonly id: string;
  readonly trackId: number;
  readonly sourceType: string;
  readonly playlistId: number | null;
  /** Identity of the server the phone knew when the play started (outbox `serverId`). */
  readonly serverId: string | null;
}

/** `at`: wall clock, epoch ms. `mono`: monotonic ms (any origin, never jumps). */
export interface Stamp {
  readonly at: number;
  readonly mono: number;
}

export type PlayerEvent = Stamp & (
  | ({ readonly type: 'started' } & PlayContext)
  | { readonly type: 'paused' }
  | { readonly type: 'resumed' }
  | { readonly type: 'buffering' }
  | { readonly type: 'seeked'; readonly positionMs: number }
  | { readonly type: 'checkpoint'; readonly positionMs: number }
  | { readonly type: 'ended'; readonly reason: EndReason }
  | { readonly type: 'interrupted' }
);

export type ActiveStatus = 'playing' | 'paused' | 'buffering';

/** The in-progress play. Persisted at every checkpoint for crash recovery. */
export interface ActivePlay extends PlayContext {
  readonly startedAt: number;
  readonly status: ActiveStatus;
  /** Accrued listening time up to `accruedUntil`. */
  readonly listenedMs: number;
  /** Monotonic time of the last event or checkpoint; `listenedMs` is exact up to here. */
  readonly accruedUntil: number;
  /** Wall time of the last event or checkpoint (diagnostics; never used for endedAt). */
  readonly lastSeenAt: number;
  /**
   * Monotonic time since the play started (playing, paused or buffering) up to
   * `accruedUntil`. endedAt = startedAt + max(elapsedMs, listenedMs), so a
   * wall-clock jump can't make a play end before it started or shorter than
   * its listening time (the server rejects both).
   */
  readonly elapsedMs: number;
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
  readonly serverId: string | null;
}

export interface RecorderState {
  readonly active: ActivePlay | null;
  /** Completed plays not yet handed to the outbox. */
  readonly completed: readonly PlayRecord[];
}

export const INITIAL_RECORDER: RecorderState = { active: null, completed: [] };

/** Fold time since `accruedUntil` into `elapsedMs`, and into `listenedMs` while playing (never backwards). */
const accrue = (play: ActivePlay, stamp: Stamp): ActivePlay => {
  const until = Math.max(stamp.mono, play.accruedUntil);
  const passed = until - play.accruedUntil;
  const gained = play.status === 'playing' ? passed : 0;
  const lastSeenAt = Math.max(stamp.at, play.lastSeenAt);
  return { ...play, listenedMs: play.listenedMs + gained, elapsedMs: play.elapsedMs + passed, accruedUntil: until, lastSeenAt };
};

/** Wall end time derived from the start and monotonic elapsed time, never shorter than listened. */
const endedAtOf = (play: ActivePlay): number => play.startedAt + Math.round(Math.max(play.elapsedMs, play.listenedMs));

const toRecord = (play: ActivePlay, reason: EndReason): PlayRecord => ({
  id: play.id,
  trackId: play.trackId,
  startedAtUtc: new Date(play.startedAt).toISOString(),
  endedAtUtc: new Date(endedAtOf(play)).toISOString(),
  listenedMs: Math.round(play.listenedMs),
  endReason: reason,
  sourceType: play.sourceType,
  playlistId: play.playlistId,
  serverId: play.serverId,
});

const close = (state: RecorderState, stamp: Stamp, reason: EndReason): RecorderState => {
  if (!state.active) return state;
  const play = accrue(state.active, stamp);
  return { active: null, completed: [...state.completed, toRecord(play, reason)] };
};

const start = (state: RecorderState, e: Extract<PlayerEvent, { type: 'started' }>): RecorderState => {
  const closed = close(state, e, 'new_play');
  const play: ActivePlay = {
    id: e.id,
    trackId: e.trackId,
    sourceType: e.sourceType,
    playlistId: e.playlistId,
    serverId: e.serverId,
    startedAt: e.at,
    status: 'playing',
    listenedMs: 0,
    elapsedMs: 0,
    accruedUntil: e.mono,
    lastSeenAt: e.at,
    positionMs: 0,
  };
  return { ...closed, active: play };
};

const withActive = (state: RecorderState, update: (play: ActivePlay) => ActivePlay): RecorderState =>
  state.active ? { ...state, active: update(state.active) } : state;

const setStatus = (status: ActiveStatus, stamp: Stamp) => (play: ActivePlay): ActivePlay => ({
  ...accrue(play, stamp),
  status,
});

/** Seek or checkpoint: accrue, then note the playhead. */
const atPosition = (stamp: Stamp, positionMs: number) => (play: ActivePlay): ActivePlay => ({
  ...accrue(play, stamp),
  positionMs,
});

export const reducePlayerEvent = (state: RecorderState, event: PlayerEvent): RecorderState => {
  switch (event.type) {
    case 'started': return start(state, event);
    case 'paused': return withActive(state, setStatus('paused', event));
    case 'buffering': return withActive(state, setStatus('buffering', event));
    case 'resumed': return withActive(state, setStatus('playing', event));
    case 'seeked': return withActive(state, atPosition(event, event.positionMs));
    case 'checkpoint': return withActive(state, atPosition(event, event.positionMs));
    case 'ended': return close(state, event, event.reason);
    case 'interrupted': return close(state, event, 'interrupted');
  }
};

/**
 * A play restored into a new JS runtime: the monotonic clock has a new
 * origin, and the time between the last checkpoint and now is unknown, so it
 * is not counted. Status follows what the native player is doing now.
 */
export const rebaseActive = (play: ActivePlay, stamp: Stamp, playing: boolean): ActivePlay => ({
  ...play,
  accruedUntil: stamp.mono,
  lastSeenAt: Math.max(stamp.at, play.lastSeenAt),
  status: playing ? 'playing' : 'paused',
});

export const reducePlayerEvents = (state: RecorderState, events: readonly PlayerEvent[]): RecorderState =>
  events.reduce(reducePlayerEvent, state);

/** Hand completed records to the outbox and clear them from the state. */
export const takeCompleted = (state: RecorderState): { state: RecorderState; records: readonly PlayRecord[] } => ({
  state: { ...state, completed: [] },
  records: state.completed,
});

/**
 * After process death: the persisted active play (saved after each checkpoint)
 * ends at its last checkpoint (start + elapsed). Time after that is unknown
 * and not counted.
 */
export const recoverAfterCrash = (persisted: ActivePlay | null): PlayRecord | null =>
  persisted ? toRecord(persisted, 'interrupted') : null;
