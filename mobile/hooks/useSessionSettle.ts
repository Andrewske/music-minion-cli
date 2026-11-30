/**
 * Wait for one organizer session's outbox commands to reach the server before
 * an online action that depends on its membership (features/offline/organizer/settle.ts).
 * `syncing` is true while waiting, for the status bar's "Syncing…" line.
 */
import { useCallback, useState } from 'react';
import { waitForSessionSettled, type SettleDeps } from '../features/offline/organizer/settle';
import { outboxService, useConnectivityStore, useOutboxStore } from '../stores/offlineStores';

const settleDeps = (): SettleDeps => ({
  getLog: () => useOutboxStore.getState().log,
  subscribe: (listener) => useOutboxStore.subscribe((s) => listener(s.log)),
  kick: () => { void outboxService.drain(true); },
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  serverId: useConnectivityStore.getState().knownServerId,
});

export interface SessionSettle {
  readonly syncing: boolean;
  /** Resolves when `sessionId` has nothing in flight; rejects with a user-facing message otherwise. */
  readonly ensureSettled: (sessionId: string | undefined) => Promise<void>;
}

export function useSessionSettle(): SessionSettle {
  const [syncing, setSyncing] = useState(false);
  const ensureSettled = useCallback(async (sessionId: string | undefined): Promise<void> => {
    if (!sessionId) return;
    setSyncing(true);
    try {
      await waitForSessionSettled(settleDeps(), sessionId);
    } finally {
      setSyncing(false);
    }
  }, []);
  return { syncing, ensureSettled };
}
