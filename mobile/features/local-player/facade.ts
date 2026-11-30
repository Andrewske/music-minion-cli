/**
 * One read interface over both owners for PlayerBar, NowPlaying, UpNextList
 * and PlayerActionRow. Each field is a pair of selectors (server store,
 * local store) that return stable references, so components subscribe to
 * exactly the field they draw.
 */
import type { PlayerStore, Track } from '@music-minion/shared';
import { currentTrack } from '../offline/local-queue/localQueue';
import type { LocalPlayerState } from './localPlayerStore';
import type { PlaybackOwner } from './ownership';

export interface ViewField<T> {
  readonly server: (s: PlayerStore) => T;
  readonly local: (l: LocalPlayerState) => T;
}


export const VIEW = {
  track: { server: (s) => s.currentTrack, local: (l) => currentTrack(l.queue) } as ViewField<Track | null>,
  isPlaying: { server: (s) => s.isPlaying, local: (l) => l.isPlaying } as ViewField<boolean>,
  queue: { server: (s) => s.queue, local: (l) => l.queue.tracks } as ViewField<readonly Track[]>,
  queueIndex: { server: (s) => s.queueIndex, local: (l) => l.queue.index } as ViewField<number>,
  shuffle: { server: (s) => s.shuffleEnabled, local: (l) => l.queue.shuffled } as ViewField<boolean>,
  error: { server: (s) => s.playbackError, local: (l) => l.error } as ViewField<string | null>,
  /** Audio plays here: always true in local mode. */
  isThisDeviceActive: { server: (s) => s.isThisDeviceActive, local: () => true } as ViewField<boolean>,
} as const;

export const pickView = <T>(field: ViewField<T>, owner: PlaybackOwner, server: PlayerStore, local: LocalPlayerState): T =>
  owner === 'local' ? field.local(local) : field.server(server);

/** Device transfer means nothing while the phone plays on its own. */
export const canTransferDevice = (owner: PlaybackOwner): boolean => owner === 'server';

/**
 * "Resume on server" shows only in local mode once the server is back: the
 * API answers (the POST can land) AND the sync WebSocket is up (the server
 * can drive this device afterwards).
 */
export const showResumeOnServer = (owner: PlaybackOwner, apiReachable: boolean, remoteControlReady: boolean): boolean =>
  owner === 'local' && apiReachable && remoteControlReady;

export interface TransportActions {
  readonly play: () => void;
  readonly pause: () => void;
  readonly next: () => void;
  readonly prev: () => void;
  readonly seekMs: (ms: number) => void;
  readonly toggleShuffle: () => void;
}

/** Server transport from the shared store; local from the driver. */
export const serverTransport = (s: PlayerStore): TransportActions => ({
  play: () => void s.resume(),
  pause: () => void s.pause(),
  next: () => void s.next(),
  prev: () => void s.prev(),
  seekMs: (ms) => void s.seek(ms),
  toggleShuffle: () => void s.toggleShuffleSmooth(),
});

export const pickTransport = (owner: PlaybackOwner, server: TransportActions, local: TransportActions): TransportActions =>
  owner === 'local' ? local : server;
