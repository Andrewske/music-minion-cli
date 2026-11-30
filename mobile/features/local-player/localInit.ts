/**
 * Local player cold start, in order. It also runs in a headless runtime (a
 * native event booted JS with no UI, where useOfflineRuntime never mounts),
 * so it hydrates the persisted connectivity prefs itself: the known server id
 * must be there before restore decides whether the persisted queue belongs to
 * this server and before any play is stamped.
 */
export interface LocalInitSteps {
  /** Persisted connectivity prefs (knownServerId). */
  readonly hydrateConnectivity: () => Promise<void>;
  /** On-device file index: restored items must resolve to files, not streams. */
  readonly hydrateLibrary: () => Promise<void>;
  readonly restore: () => Promise<void>;
  /** Restore threw: mark the store restored so routing still happens. */
  readonly onRestoreFailed: () => void;
  /** Background work after restore: delivery, connectivity watch, takeover. */
  readonly afterRestore: () => void;
}

/** Memoized; never rejects. A failed hydrate never blocks the restore. */
export function createLocalInit(steps: LocalInitSteps): () => Promise<void> {
  let started: Promise<void> | null = null;
  const run = async (): Promise<void> => {
    await steps.hydrateConnectivity().catch(() => undefined);
    await steps.hydrateLibrary().catch(() => undefined);
    await steps.restore().catch(() => steps.onRestoreFailed());
    steps.afterRestore();
  };
  return () => {
    started ??= run();
    return started;
  };
}
