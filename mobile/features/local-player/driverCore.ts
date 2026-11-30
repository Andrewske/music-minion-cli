/**
 * Shared plumbing for the local driver modules (localDriver.ts,
 * playDelivery.ts): the deps they run against and small state/native readers.
 */
import type { MediaItem, PlaybackState, RepeatMode } from '@rntp/player';
import type { Track } from '@music-minion/shared';
import type { Rng } from '../offline/local-queue/localQueue';
import type { Stamp } from '../offline/play-recorder/playRecorder';
import type { PlaybackSource } from '../local-library/resolver';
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
  getProgress: () => { position: number; duration?: number };
  getPlaybackState: () => PlaybackState;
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
  /** Wall clock (epoch ms): startedAt/endedAt, checkpoints. */
  now: () => number;
  /** Monotonic clock (ms, any origin): listening time only. */
  monoNow: () => number;
  /** Server identity known right now; a local queue is stamped with it when built. */
  serverId: () => string | null;
  /** Resolves once native getters read the connected controller (nativeReady.ts). */
  nativeReady: () => Promise<void>;
  newId: () => string;
  rng: Rng;
}

export type Patch = Partial<LocalPlayerState>;

export const get = (deps: LocalDriverDeps): LocalPlayerState => deps.store.getState();
export const patch = (deps: LocalDriverDeps, p: Patch): void => deps.store.setState(p);
export const patchRuntime = (deps: LocalDriverDeps, p: Partial<LocalPlayerState['runtime']>): void =>
  patch(deps, { runtime: { ...get(deps).runtime, ...p } });
export const isLocal = (deps: LocalDriverDeps): boolean => get(deps).ownership.owner === 'local';
export const stampOf = (deps: LocalDriverDeps): Stamp => ({ at: deps.now(), mono: deps.monoNow() });
export const positionMs = (deps: LocalDriverDeps): number => Math.round(deps.rntp.getProgress().position * 1000);
export const nativeIds = (deps: LocalDriverDeps): string[] => deps.rntp.getQueue().map((i) => i.mediaId ?? '');
export const activeIndex = (deps: LocalDriverDeps): number => deps.rntp.getActiveMediaItemIndex() ?? 0;
/** Media id of the native active item; null with an empty native queue. */
export const activeId = (deps: LocalDriverDeps): string | null =>
  deps.rntp.getActiveMediaItemIndex() === null ? null : nativeIds(deps)[activeIndex(deps)] ?? null;

/** Count a local transport action (handback fence). */
export const bumpTransport = (deps: LocalDriverDeps): void =>
  patchRuntime(deps, { transportSeq: get(deps).runtime.transportSeq + 1 });
