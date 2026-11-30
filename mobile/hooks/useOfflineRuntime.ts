/**
 * Mounted once in app/_layout.tsx. Thin effects only; the rules live in
 * features/offline/*:
 * - probes GET /health (hysteresis in connectivity.ts) and mirrors the sync
 *   WebSocket status into the connectivity store;
 * - points React Query's onlineManager at apiReachable (not NetInfo);
 * - drains the outbox on start, on offline -> online, and on foreground;
 * - refreshes the prepared snapshots on start and on reconnect.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { onlineManager } from '@tanstack/react-query';
import { healthUrl } from '../features/settings/connectionHealth';
import {
  becameReachable,
  isApiReachable,
  nextProbeDelayMs,
  parseHealth,
  type ProbeResult,
  type WsStatus,
} from '../features/offline/connectivity/connectivity';
import { outboxService, useConnectivityStore, useSnapshotStore } from '../stores/offlineStores';

const PROBE_TIMEOUT_MS = 5000;

async function probe(serverUrl: string): Promise<ProbeResult> {
  try {
    const res = await fetch(healthUrl(serverUrl), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: 'no-store' });
    if (!res.ok) return { ok: false, error: `/health: HTTP ${res.status}` };
    return parseHealth(await res.json());
  } catch (err) {
    return { ok: false, error: `/health: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Self-rescheduling probe loop; `kick` probes now (foreground, toggle off). */
function startProbeLoop(serverUrl: string): { stop: () => void; kick: () => void } {
  const cell: { timer: ReturnType<typeof setTimeout> | null; stopped: boolean; busy: boolean } = { timer: null, stopped: false, busy: false };
  const schedule = (): void => {
    const delay = nextProbeDelayMs(useConnectivityStore.getState());
    if (!cell.stopped && delay !== null) cell.timer = setTimeout(run, delay);
  };
  const run = (): void => {
    if (cell.busy || useConnectivityStore.getState().manualOffline) return;
    if (cell.timer) clearTimeout(cell.timer);
    cell.timer = null;
    cell.busy = true;
    void probe(serverUrl).then((result) => {
      cell.busy = false;
      if (cell.stopped) return;
      useConnectivityStore.getState().recordProbe(result, Date.now());
      schedule();
    });
  };
  run();
  return { stop: () => { cell.stopped = true; if (cell.timer) clearTimeout(cell.timer); }, kick: run };
}

/** React Query pauses fetches while the API is unreachable or Offline mode is on. */
function bindOnlineManager(): void {
  onlineManager.setEventListener((setOnline) => {
    setOnline(isApiReachable(useConnectivityStore.getState()));
    return useConnectivityStore.subscribe((s) => setOnline(isApiReachable(s)));
  });
}

function onReconnect(): void {
  void outboxService.drain(true);
  void useSnapshotStore.getState().refresh();
}

async function startUp(): Promise<void> {
  await Promise.all([useConnectivityStore.getState().hydrate(), useSnapshotStore.getState().hydrate(), outboxService.reload()]);
  void outboxService.drain();
}

export function useOfflineRuntime(serverUrl: string | null, wsStatus: WsStatus): void {
  useEffect(() => {
    bindOnlineManager();
    void startUp();
    return useConnectivityStore.subscribe((next, prev) => {
      if (becameReachable(prev, next)) onReconnect();
    });
  }, []);

  useEffect(() => {
    useConnectivityStore.getState().setWsStatus(wsStatus);
  }, [wsStatus]);

  useEffect(() => {
    if (!serverUrl) return undefined;
    const loop = startProbeLoop(serverUrl);
    const unsubToggle = useConnectivityStore.subscribe((next, prev) => {
      if (prev.manualOffline && !next.manualOffline) loop.kick();
    });
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      loop.kick();
      void outboxService.drain();
    });
    return () => { loop.stop(); unsubToggle(); sub.remove(); };
  }, [serverUrl]);
}
