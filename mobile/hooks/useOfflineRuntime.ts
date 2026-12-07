/**
 * Mounted once in app/_layout.tsx. Thin effects only; the rules live in
 * features/offline/*:
 * - probes GET /health (hysteresis in connectivity.ts) and mirrors the sync
 *   WebSocket status into the connectivity store;
 * - points React Query's onlineManager at apiReachable (not NetInfo);
 * - drains the outbox on start and on foreground, and drains then refreshes
 *   the prepared snapshots (playlists + organizer sessions) whenever the
 *   validated server changes: offline -> online, or another server validated
 *   while online (snapshot writers also reject a fetch that raced a write:
 *   appliedJournal.judgeFetch);
 * - folds the outbox's applied journal into prepared organizer sessions;
 * - shows the snapshots of the known server only.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { onlineManager } from '@tanstack/react-query';
import { healthUrl } from '../features/settings/connectionHealth';
import {
  isApiReachable,
  nextProbeDelayMs,
  parseHealth,
  type ProbeResult,
  type WsStatus,
} from '../features/offline/connectivity/connectivity';
import { needsResync } from '../features/offline/connectivity/serverTarget';
import { newlyApplied } from '../features/offline/outbox/appliedJournal';
import { drainThenRefresh } from '../features/offline/snapshots/reconnect';
import { outboxService, useConnectivityStore, useOrganizerSnapshotStore, useOutboxStore, useSnapshotStore } from '../stores/offlineStores';

const PROBE_TIMEOUT_MS = 5000;

async function probe(serverUrl: string): Promise<ProbeResult> {
  try {
    const res = await fetch(healthUrl(serverUrl), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: 'no-store' });
    if (!res.ok) return { ok: false, error: `/health: HTTP ${res.status}` };
    const result = parseHealth(await res.json());
    // The id is valid for this URL only: runs pin both (serverTarget.ts).
    return result.ok ? { ...result, baseUrl: serverUrl } : result;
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

/** Drain first, so the refreshed snapshots already show this phone's writes. Runs read the target themselves. */
function resync(): Promise<void> {
  return drainThenRefresh(() => outboxService.drain(true), [
    () => useSnapshotStore.getState().refresh(),
    () => useOrganizerSnapshotStore.getState().refresh(),
  ]);
}

const ORGANIZER_KINDS: ReadonlySet<string> = new Set(['bucket.assign', 'bucket.unassign']);

/** New applied organizer outcomes fold into the prepared sessions (acked once on disk). */
function foldAppliedOrganizerOps(): () => void {
  return useOutboxStore.subscribe((next, prev) => {
    if (newlyApplied(prev.log, next.log).some((r) => ORGANIZER_KINDS.has(r.kind))) void useOrganizerSnapshotStore.getState().foldApplied();
  });
}

/** Snapshots are per server: follow the validated identity. */
function followKnownServer(): () => void {
  return useConnectivityStore.subscribe((next, prev) => {
    if (next.knownServerId === prev.knownServerId) return;
    void useSnapshotStore.getState().showServer(next.knownServerId);
    void useOrganizerSnapshotStore.getState().showServer(next.knownServerId);
  });
}

/** Connectivity first: the snapshot stores open the known server's files. */
async function startUp(): Promise<void> {
  await useConnectivityStore.getState().hydrate();
  await Promise.all([useSnapshotStore.getState().hydrate(), useOrganizerSnapshotStore.getState().hydrate(), outboxService.reload()]);
  await useOrganizerSnapshotStore.getState().foldApplied(); // outcomes recorded before a crash/restart
  void outboxService.drain();
}

export function useOfflineRuntime(serverUrl: string | null, wsStatus: WsStatus): void {
  useEffect(() => {
    bindOnlineManager();
    void startUp();
    const unfold = foldAppliedOrganizerOps();
    const unfollow = followKnownServer();
    const unsub = useConnectivityStore.subscribe((next, prev) => {
      if (needsResync(prev, next)) void resync();
    });
    return () => { unfold(); unfollow(); unsub(); };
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
    // The pi said it isn't the server the outbox drained for: re-probe so the
    // connectivity store learns the new identity (and quarantines old entries).
    const unsubMismatch = useOutboxStore.subscribe((next, prev) => {
      if (next.lastDrain !== prev.lastDrain && next.lastDrain?.status === 'server_mismatch') loop.kick();
    });
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      loop.kick();
      void outboxService.drain();
    });
    return () => { loop.stop(); unsubToggle(); unsubMismatch(); sub.remove(); };
  }, [serverUrl]);
}
