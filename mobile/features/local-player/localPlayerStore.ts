/**
 * Local player state (mobile only). Holds no logic beyond plain setters:
 * the driver (localDriver.ts) owns every transition so foreground listeners,
 * the headless handler and remote handlers all go through one path.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { PlayContext } from '@music-minion/shared';
import { EMPTY_QUEUE } from '../offline/local-queue/localQueue';
import type { LocalQueue } from '../offline/local-queue/localQueue';
import type { EndReason } from '../offline/play-recorder/playRecorder';
import type { PlaybackSource } from '../local-library/resolver';
import { INITIAL_OWNERSHIP } from './ownership';
import type { Ownership } from './ownership';
import { INITIAL_SESSION } from './recorderSession';
import type { RecorderSession } from './recorderSession';
import type { TakeoverMark } from './persistence';

export interface DriverRuntime {
  /** Why the current item is about to end, set by the action that ends it. */
  readonly pendingReason: EndReason | null;
  /** Media id that already had its one local-file -> stream retry. */
  readonly retriedItemId: string | null;
  readonly consecutiveErrors: number;
  /** Sources of the native window, by media id. */
  readonly sources: Readonly<Record<string, PlaybackSource>>;
  /** Play ids with an outbox append in flight (never appended twice at once). */
  readonly delivering: readonly string[];
  /** Why the last append failed; the play stays in the checkpoint for a retry. */
  readonly deliveryError: string | null;
  /** `<generation>:<media id>` whose Ended was handled (each terminal state once). */
  readonly endedFor: string | null;
  /** Bumped by every local transport action (play, pause, seek, skip): fences a handback. */
  readonly transportSeq: number;
}

export interface LocalPlayerState {
  readonly ownership: Ownership;
  readonly queue: LocalQueue;
  /** Context the queue came from; handback sends it to the server. */
  readonly context: PlayContext | null;
  readonly isPlaying: boolean;
  readonly error: string | null;
  /** Persisted state has been read (or there was none). */
  readonly restored: boolean;
  readonly session: RecorderSession;
  /** Set when local took over a server play; "Resume on server" closes that play with it. */
  readonly takeover: TakeoverMark | null;
  /** Server the local queue's track ids belong to; plays and handbacks use it. */
  readonly queueServerId: string | null;
  readonly runtime: DriverRuntime;
}

export const INITIAL_RUNTIME: DriverRuntime = {
  pendingReason: null, retriedItemId: null, consecutiveErrors: 0, sources: {}, delivering: [], deliveryError: null, endedFor: null, transportSeq: 0,
};

export const INITIAL_LOCAL_STATE: LocalPlayerState = {
  ownership: INITIAL_OWNERSHIP,
  queue: EMPTY_QUEUE,
  context: null,
  isPlaying: false,
  error: null,
  restored: false,
  session: INITIAL_SESSION,
  takeover: null,
  queueServerId: null,
  runtime: INITIAL_RUNTIME,
};

export type LocalPlayerStore = UseBoundStore<StoreApi<LocalPlayerState>>;

export const createLocalPlayerStore = (initial: LocalPlayerState = INITIAL_LOCAL_STATE): LocalPlayerStore =>
  create<LocalPlayerState>(() => initial);
