/**
 * Run an organizer action that depends on one session's membership through
 * the app's session gate (features/offline/organizer/settle.ts): under the
 * session's lock, after its outbox commands reached the server.
 * `syncing` is true while waiting, for the status bar's "Syncing…" line.
 */
import { useCallback, useState } from 'react';
import { organizerGate } from '../stores/offlineStores';

export interface SessionSettle {
  readonly syncing: boolean;
  /**
   * Runs `fn` once `sessionId` (the session the action targets) has nothing
   * in flight; rejects with a user-facing message otherwise. No session: runs `fn` directly.
   */
  readonly runSettled: <T>(sessionId: string | undefined, fn: () => Promise<T>) => Promise<T>;
}

export function useSessionSettle(): SessionSettle {
  const [syncing, setSyncing] = useState(false);
  const runSettled = useCallback(<T,>(sessionId: string | undefined, fn: () => Promise<T>): Promise<T> =>
    sessionId ? organizerGate.settled(sessionId, fn, setSyncing) : fn(), []);
  return { syncing, runSettled };
}
