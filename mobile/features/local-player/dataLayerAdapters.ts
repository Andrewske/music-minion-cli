/**
 * Real seam adapters: the local player's ports implemented on top of the
 * offline data layer (connectivity store, prepared snapshots, outbox).
 */
import type { StoreApi } from 'zustand';
import type { Track } from '@music-minion/shared';
import type { ConnectivityPort, EnqueueCommand, EnqueueOpts, PreparedPlaylist, PreparedPlaylistsPort } from './seams';
import { isApiReachable, isRemoteControlReady } from '../offline/connectivity/connectivity';
import type { ConnectivityStore } from '../offline/connectivity/connectivityStore';
import { playlistFile } from '../offline/snapshots/snapshots';
import type { PlaylistSnapshot, SnapshotTrack } from '../offline/snapshots/snapshots';

export function connectivityPort(store: StoreApi<ConnectivityStore>): ConnectivityPort {
  const current = (): boolean => isApiReachable(store.getState());
  return {
    isApiReachable: current,
    isRemoteControlReady: () => isRemoteControlReady(store.getState()),
    subscribe: (listener) => {
      let previous = current();
      return store.subscribe((state) => {
        const next = isApiReachable(state);
        if (next === previous) return;
        previous = next;
        listener(next);
      });
    },
    subscribeServerId: (listener) => {
      let previous = store.getState().knownServerId;
      return store.subscribe((state) => {
        if (state.knownServerId === previous) return;
        previous = state.knownServerId;
        listener(state.knownServerId);
      });
    },
  };
}

export const snapshotTrackToTrack = (t: SnapshotTrack): Track => ({
  id: t.id,
  title: t.title,
  ...(t.artist ? { artist: t.artist } : {}),
  ...(t.duration != null ? { duration: t.duration } : {}),
  library_relpath: t.libraryRelpath,
});

const isSnapshot = (raw: unknown, id: number): raw is PlaylistSnapshot =>
  typeof raw === 'object' && raw !== null && (raw as { playlistId?: unknown }).playlistId === id &&
  Array.isArray((raw as { tracks?: unknown }).tracks);

export function preparedPlaylistsPort(readFile: (name: string) => Promise<unknown>): PreparedPlaylistsPort {
  return {
    getPreparedPlaylist: async (playlistId): Promise<PreparedPlaylist | null> => {
      const raw = await readFile(playlistFile(playlistId)).catch(() => null);
      if (!isSnapshot(raw, playlistId)) return null;
      return { id: playlistId, tracks: raw.tracks.map(snapshotTrackToTrack) };
    },
  };
}

export const outboxEnqueue = (
  enqueue: (kind: string, payload: unknown, entityKeys: readonly string[], opts?: EnqueueOpts) => Promise<unknown>,
): EnqueueCommand => async (kind, payload, entityKeys, opts) => {
  await enqueue(kind, payload, entityKeys, opts);
};
