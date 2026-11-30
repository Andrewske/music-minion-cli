/**
 * TEMPORARY seam adapters until feat/offline-data-layer lands. Replace in
 * stores/localPlayer.ts:
 *   - connectivity  -> the data layer's connectivity store (`apiReachable`,
 *                      manual Offline toggle). This one infers reachability
 *                      from the sync WebSocket, debounced so a blip doesn't
 *                      trigger a takeover.
 *   - prepared      -> prepared playlist snapshots in Paths.document/offline/.
 *   - enqueue       -> the file-backed outbox `enqueueCommand`. This one only
 *                      buffers in memory (plan Phase 2 item 8).
 */
import type { ConnectivityPort, EnqueueCommand, PreparedPlaylistsPort } from './seams';

/** WS down this long before the API counts as unreachable. */
export const UNREACHABLE_AFTER_MS = 10_000;

export interface WsConnectivity extends ConnectivityPort {
  /** Feed the sync WebSocket status ('connected' | 'connecting' | 'offline'). */
  reportWsStatus: (status: string) => void;
}

type Timer = ReturnType<typeof setTimeout>;

export function createWsConnectivity(delayMs: number = UNREACHABLE_AFTER_MS): WsConnectivity {
  let reachable = false;
  let timer: Timer | null = null;
  const listeners = new Set<(r: boolean) => void>();
  const setReachable = (value: boolean): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (value === reachable) return;
    reachable = value;
    listeners.forEach((l) => l(value));
  };
  return {
    isApiReachable: () => reachable,
    isRemoteControlReady: () => reachable,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeServerId: () => () => undefined,
    reportWsStatus: (status) => {
      if (status === 'connected') setReachable(true);
      else if (reachable && timer === null) timer = setTimeout(() => setReachable(false), delayMs);
    },
  };
}

export const noPreparedPlaylists: PreparedPlaylistsPort = { getPreparedPlaylist: async () => null };

export interface BufferedCommand {
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
}

export function createMemoryOutbox(): { enqueue: EnqueueCommand; drain: () => readonly BufferedCommand[] } {
  let buffer: readonly BufferedCommand[] = [];
  return {
    enqueue: async (kind, payload, entityKeys) => { buffer = [...buffer, { kind, payload, entityKeys }]; },
    drain: () => { const out = buffer; buffer = []; return out; },
  };
}
