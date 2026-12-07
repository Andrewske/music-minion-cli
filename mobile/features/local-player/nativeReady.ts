/**
 * Waits for RNTP's Android controller to connect before anyone reads native
 * state to make a decision (restoreLocal: adopt a surviving queue or replace it).
 *
 * RNTP 5.13 has no readiness event or promise. Until the controller connects,
 * every getter returns a default (`getQueue()` -> [], `getActiveMediaItemIndex()`
 * -> null, `getProgress()` -> all zeros) even while the playback service plays
 * (audio.ts, setupPlayer remarks; TrackPlayerModule.kt `sync { mc -> }` with a
 * null controller). After connecting, an empty player reports
 * `duration = C.TIME_UNSET / 1000` (a huge negative number), never exactly 0,
 * and a loaded one reports an active index. So "connected" is: an active item,
 * or a non-zero duration. If neither shows up before RNTP's own 10 s startup
 * deadline, the caller proceeds anyway (the connection failed, or the
 * heuristic broke with an RNTP upgrade).
 */

export interface ReadinessProbe {
  getActiveMediaItemIndex: () => number | null;
  getProgress: () => { position: number; duration?: number };
}

/** RNTP's controller connection + configuration deadline (setupPlayer remarks). */
export const CONTROLLER_STARTUP_DEADLINE_MS = 10_000;

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** True once the getters read the connected controller, not startup defaults. */
export const controllerConnected = (rntp: ReadinessProbe): boolean =>
  rntp.getActiveMediaItemIndex() !== null || (rntp.getProgress().duration ?? 0) !== 0;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves true when connected, false at the deadline. Never rejects. */
export async function waitForNativeReady(rntp: ReadinessProbe, opts: WaitOptions = {}): Promise<boolean> {
  const { timeoutMs = CONTROLLER_STARTUP_DEADLINE_MS, intervalMs = 100, sleep = defaultSleep, now = Date.now } = opts;
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      if (controllerConnected(rntp)) return true;
    } catch {
      // A getter threw (module tearing down): keep polling until the deadline.
    }
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
}
