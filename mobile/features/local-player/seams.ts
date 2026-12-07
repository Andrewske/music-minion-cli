/**
 * Narrow interfaces the local player depends on. The data layer
 * (feat/offline-data-layer: connectivity store, file-backed outbox, prepared
 * playlist snapshots) implements them; until it lands, stores/localPlayer.ts
 * wires temporary adapters. Swapping is a few lines there.
 */
import type { Track } from '@music-minion/shared';

/** Decision 4 `apiReachable` (validated /health, manual Offline toggle forces false). */
export interface ConnectivityPort {
  isApiReachable: () => boolean;
  /** Decision 4 `remoteControlReady`: the sync WebSocket is connected. */
  isRemoteControlReady: () => boolean;
  /** Called with the new value on every change. Returns an unsubscribe. */
  subscribe: (listener: (reachable: boolean) => void) => () => void;
  /** Called when the known server identity changes. Returns an unsubscribe. */
  subscribeServerId: (listener: (serverId: string | null) => void) => () => void;
}

export interface PreparedPlaylist {
  readonly id: number;
  readonly tracks: readonly Track[];
}

export interface PreparedPlaylistsPort {
  getPreparedPlaylist: (playlistId: number) => Promise<PreparedPlaylist | null>;
}

export interface EnqueueOpts {
  /** Stable command id: re-appending the same id is a no-op (idempotent retry). */
  readonly id?: string;
  /** Identity of the server the data came from; defaults to the known server id. */
  readonly serverId?: string;
}

/**
 * Durable outbox append (Decision 2). Resolves once the entry is on disk;
 * rejects when it can't be appended (e.g. no server identity known yet).
 */
export type EnqueueCommand = (kind: string, payload: unknown, entityKeys: readonly string[], opts?: EnqueueOpts) => Promise<void>;

/** Small named text files under one directory in Paths.document. */
export interface FileStore {
  read: (name: string) => Promise<string | null>;
  write: (name: string, text: string) => void;
  remove: (name: string) => void;
}
