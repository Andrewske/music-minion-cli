import { useEffect } from 'react';
import TrackPlayer from '@rntp/player';
import { getDefaultApiClient } from '@music-minion/shared';
import type { PlayerStore } from '@music-minion/shared';
import { usePlayerStore } from '../stores/playerStore';
import { initLocalPlayer, takeServerLoadedOverride, useLocalPlayerStore } from '../stores/localPlayer';
import { resolvePlaybackUri } from '../services/playbackSource';
import { registerForegroundPlaybackListeners, resetRetryTracking } from '../services/playbackEvents';
import { isPlayerSetup, setupPlayerOnce } from '../services/playerSetup';
import { ALL_CHANGES, OWNER_CHANGES, diffServer, syncServer } from '../features/local-player/serverDriver';
import type { ServerChanges, ServerDriverDeps } from '../features/local-player/serverDriver';
import type { LocalPlayerState } from '../features/local-player/localPlayerStore';

/**
 * Backend artwork URL for a track. Mirrors getStreamUrl: baseUrl already
 * includes the `/api` prefix. Used for lockscreen art via setMediaItem.
 */
function getArtworkUrl(trackId: number): string {
  return `${getDefaultApiClient().getBaseUrl()}/tracks/${trackId}/artwork`;
}

/** Server mode drives RNTP only while it owns playback, after the local restore. */
const serverDrives = (): boolean => {
  const local = useLocalPlayerStore.getState();
  return isPlayerSetup() && local.restored && local.ownership.owner === 'server';
};

const serverDeps: ServerDriverDeps = {
  rntp: TrackPlayer,
  resolveUrl: (track) => resolvePlaybackUri(track).url,
  artworkUrl: getArtworkUrl,
  resetRetry: resetRetryTracking,
  serverDrives,
};

const ownerKey = (s: LocalPlayerState): string => `${s.ownership.owner}:${s.ownership.generation}:${s.restored}`;

/** Subscribe the server driver to the player store; owner switches force a resync. */
function subscribeServerDriver(): () => void {
  let loaded: number | null = null;
  const run = (state: PlayerStore, changes: ServerChanges): void => {
    loaded = syncServer(serverDeps, state, changes, loaded);
  };
  run(usePlayerStore.getState(), ALL_CHANGES);
  const unsubServer = usePlayerStore.subscribe((next, prev) => run(next, diffServer(prev, next)));
  const unsubLocal = useLocalPlayerStore.subscribe((next, prev) => {
    if (ownerKey(next) === ownerKey(prev) || next.ownership.owner !== 'server') return;
    // Handback keeps the native item playing: treat it as loaded. Otherwise reload.
    loaded = takeServerLoadedOverride();
    run(usePlayerStore.getState(), OWNER_CHANGES);
  });
  return () => { unsubServer(); unsubLocal(); };
}

/**
 * The single RNTP driver. Mount it ONCE, via <PlaybackEngine /> (renders null).
 *
 * Server mode (unchanged behaviour): load, play/pause, volume and seeks follow
 * the shared player store, one setMediaItem per track (serverDriver.ts).
 * Local mode: the local driver owns RNTP's native queue (localDriver.ts); it
 * is driven by UI actions, remote handlers and native events, so nothing
 * here subscribes to it except the ownership switch.
 *
 * Subscriptions instead of effects: store changes don't re-render anything.
 * Position is read by leaf components (usePlaybackPosition), never here.
 */
export function usePlaybackEngine(): void {
  useEffect(() => {
    setupPlayerOnce();
    // End/error handling lives in services/playbackEvents.ts (shared with the
    // background headless handler); registration is module-guarded.
    registerForegroundPlaybackListeners();
    void initLocalPlayer();
    return subscribeServerDriver();
  }, []);
}
