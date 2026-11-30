/**
 * Server-mode RNTP driving: today's usePlaybackEngine effects (load on track
 * change, play/pause, pause when another device takes over, volume, seeks),
 * expressed as a diff over player-store snapshots so they can be gated on
 * ownership and tested. Behaviour while the server owns playback is
 * unchanged: one setMediaItem per track, the store drives advance.
 *
 * While local owns playback, server store changes (sync:full, slim
 * broadcasts, device broadcasts, late POST rollbacks, queue fetches) keep
 * updating the store but never reach RNTP. Volume is the user's setting and
 * applies in both modes.
 */
import type { MediaItem } from '@rntp/player';
import { getCurrentPosition } from '@music-minion/shared';
import type { PlayerStore } from '@music-minion/shared';

export interface ServerRntpPort {
  setMediaItem: (item: MediaItem) => void;
  seekTo: (positionSec: number) => void;
  play: () => void;
  pause: () => void;
  setVolume: (volume: number) => void;
}

export interface ServerDriverDeps {
  rntp: ServerRntpPort;
  resolveUrl: (track: NonNullable<PlayerStore['currentTrack']>) => string;
  artworkUrl: (trackId: number) => string;
  /** New playthrough: the incoming track gets its one in-place retry. */
  resetRetry: () => void;
  /** Server owns playback and the local player has restored. */
  serverDrives: () => boolean;
}

export interface ServerChanges {
  readonly load: boolean;
  readonly playPause: boolean;
  readonly inactive: boolean;
  readonly volume: boolean;
  readonly seek: boolean;
}

export const ALL_CHANGES: ServerChanges = { load: true, playPause: true, inactive: true, volume: true, seek: true };

/** Ownership just came back to the server: reload/apply state, but don't re-seek. */
export const OWNER_CHANGES: ServerChanges = { load: true, playPause: true, inactive: true, volume: false, seek: false };

/** Which of the old effects' dependency lists changed. */
export const diffServer = (prev: PlayerStore, next: PlayerStore): ServerChanges => {
  const active = prev.isThisDeviceActive !== next.isThisDeviceActive;
  return {
    load: active || prev.currentTrack?.id !== next.currentTrack?.id,
    playPause: active || prev.isPlaying !== next.isPlaying,
    inactive: active,
    volume: prev.volume !== next.volume || prev.isMuted !== next.isMuted,
    seek: active || prev.lastSeekAt !== next.lastSeekAt,
  };
};

function loadTrack(deps: ServerDriverDeps, state: PlayerStore): void {
  const track = state.currentTrack;
  if (!track) return;
  deps.resetRetry();
  try {
    deps.rntp.setMediaItem({
      mediaId: track.id.toString(),
      url: deps.resolveUrl(track),
      title: track.title,
      artist: track.artist ?? 'Unknown Artist',
      duration: track.duration,
      artworkUrl: deps.artworkUrl(track.id),
    });
    const pos = getCurrentPosition(state) / 1000;
    if (pos > 1) deps.rntp.seekTo(pos);
    if (state.isPlaying) deps.rntp.play();
  } catch (err) {
    state.setPlaybackError(err instanceof Error ? err.message : 'Failed to load track');
  }
}

/** Returns the track id now loaded (the old hook's lastLoadedTrackIdRef). */
function applyLoad(deps: ServerDriverDeps, state: PlayerStore, loaded: number | null): number | null {
  if (!state.isThisDeviceActive || !state.currentTrack) return loaded;
  if (loaded === state.currentTrack.id) return loaded;
  loadTrack(deps, state);
  return state.currentTrack.id;
}

function applyTransport(deps: ServerDriverDeps, state: PlayerStore, changes: ServerChanges): void {
  const live = state.isThisDeviceActive && state.currentTrack !== null;
  if (changes.playPause && live) {
    if (state.isPlaying) deps.rntp.play();
    else deps.rntp.pause();
  }
  if (changes.inactive && !state.isThisDeviceActive) deps.rntp.pause();
  if (changes.seek && live && state.lastSeekAt !== 0) deps.rntp.seekTo(getCurrentPosition(state) / 1000);
}

/** Apply one store change. Returns the loaded track id to carry forward. */
export function syncServer(deps: ServerDriverDeps, state: PlayerStore, changes: ServerChanges, loaded: number | null): number | null {
  if (changes.volume) deps.rntp.setVolume(state.isMuted ? 0 : state.volume);
  if (!deps.serverDrives()) return loaded;
  const nowLoaded = changes.load ? applyLoad(deps, state, loaded) : loaded;
  applyTransport(deps, state, changes);
  return nowLoaded;
}
