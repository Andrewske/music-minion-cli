/**
 * Facade hooks: player UI reads one interface over the server player store
 * and the local player (features/local-player/facade.ts).
 */
import { useMemo, useSyncExternalStore } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { connectivity, localTransport, useLocalPlayerStore } from '../../stores/localPlayer';
import { useConnectivityStore } from '../../stores/offlineStores';
import { isRemoteControlReady } from '../../features/offline/connectivity/connectivity';
import { pickTransport, serverTransport } from '../../features/local-player/facade';
import type { TransportActions, ViewField } from '../../features/local-player/facade';
import type { PlaybackOwner } from '../../features/local-player/ownership';

export function usePlaybackOwner(): PlaybackOwner {
  return useLocalPlayerStore((s) => s.ownership.owner);
}

/** One field from whichever store owns playback. Subscribes to both selectors. */
export function usePlayerView<T>(field: ViewField<T>): T {
  const owner = usePlaybackOwner();
  const server = usePlayerStore(field.server);
  const local = useLocalPlayerStore(field.local);
  return owner === 'local' ? local : server;
}

/** Transport actions for the active owner. Stable per owner. */
export function useTransport(): TransportActions {
  const owner = usePlaybackOwner();
  return useMemo(() => pickTransport(owner, serverTransport(usePlayerStore.getState()), localTransport), [owner]);
}

export function useApiReachable(): boolean {
  return useSyncExternalStore(connectivity.subscribe, connectivity.isApiReachable);
}

/** Decision 4 `remoteControlReady` (sync WebSocket connected). */
export function useRemoteControlReady(): boolean {
  return useConnectivityStore((s) => isRemoteControlReady(s));
}
