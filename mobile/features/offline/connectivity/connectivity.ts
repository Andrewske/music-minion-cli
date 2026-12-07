/**
 * Connectivity states (offline plan, Decision 4), as pure data + transitions.
 *
 * - apiReachable: validated `/health` with hysteresis (offline after
 *   FAILURES_TO_OFFLINE consecutive failed probes, online after one success),
 *   forced false by the manual Offline mode toggle.
 * - remoteControlReady: the sync WebSocket is connected (the server sends no
 *   device-registration ack, so "connected" is the closest signal).
 * - knownServerId: the last server_id a probe validated; persisted, it is the
 *   identity new outbox entries are written against.
 */
export type WsStatus = 'connected' | 'connecting' | 'offline';

export interface ConnectivityState {
  /** Probe verdict after hysteresis, ignoring the manual toggle. */
  readonly probeReachable: boolean;
  readonly consecutiveFailures: number;
  /** server_id from the last successful probe this session. */
  readonly serverId: string | null;
  /** API base URL that last successful probe hit (pairs with `serverId`; see serverTarget.ts). */
  readonly serverBaseUrl: string | null;
  readonly knownServerId: string | null;
  readonly manualOffline: boolean;
  readonly wsStatus: WsStatus;
  readonly lastProbeAt: number | null;
  readonly lastError: string | null;
}

export type ProbeResult =
  | { readonly ok: true; readonly serverId: string | null; readonly baseUrl?: string }
  | { readonly ok: false; readonly error: string };

export const FAILURES_TO_OFFLINE = 2;
/** Re-probe soon after a first failure so the hysteresis decides in ~10 s. */
export const CONFIRM_DELAY_MS = 10_000;
export const ONLINE_PROBE_MS = 30_000;
export const OFFLINE_PROBE_MS = 15_000;

export const INITIAL_CONNECTIVITY: ConnectivityState = {
  probeReachable: false,
  consecutiveFailures: 0,
  serverId: null,
  serverBaseUrl: null,
  knownServerId: null,
  manualOffline: false,
  wsStatus: 'offline',
  lastProbeAt: null,
  lastError: null,
};

const HEALTHY_STATUSES: ReadonlySet<unknown> = new Set(['ok', 'healthy']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * `/health` body -> probe result. A healthy status means reachable (reads
 * work). A missing server_id only stops the outbox from draining: replaying
 * against an unidentified server is unsafe, but a broken id file on the pi
 * must not take the whole app offline.
 */
export const parseHealth = (body: unknown): ProbeResult => {
  if (!isRecord(body) || !HEALTHY_STATUSES.has(body.status)) {
    return { ok: false, error: `/health: unhealthy body ${JSON.stringify(body)}` };
  }
  const id = body.server_id;
  return { ok: true, serverId: typeof id === 'string' && id.length > 0 ? id : null };
};

export const applyProbe = (s: ConnectivityState, result: ProbeResult, now: number): ConnectivityState => {
  if (result.ok) {
    const knownServerId = result.serverId ?? s.knownServerId;
    const lastError = result.serverId ? null : '/health: server_id missing; offline changes wait until the pi reports one';
    const serverBaseUrl = result.baseUrl ?? null;
    return { ...s, probeReachable: true, consecutiveFailures: 0, serverId: result.serverId, serverBaseUrl, knownServerId, lastProbeAt: now, lastError };
  }
  const failures = s.consecutiveFailures + 1;
  const probeReachable = failures >= FAILURES_TO_OFFLINE ? false : s.probeReachable;
  return { ...s, probeReachable, consecutiveFailures: failures, lastProbeAt: now, lastError: result.error };
};

export const isApiReachable = (s: ConnectivityState): boolean => s.probeReachable && !s.manualOffline;

/**
 * The server can take playback back ("Resume on server"): sync WebSocket up and
 * the last probe validated a server_id. A pi without the offline build reports
 * none, and its /player/play can't answer a handback the phone accepts.
 */
export const isRemoteControlReady = (s: ConnectivityState): boolean =>
  !s.manualOffline && s.wsStatus === 'connected' && s.serverId !== null;


/** Delay before the next probe; null = don't probe (manual Offline mode). */
export const nextProbeDelayMs = (s: ConnectivityState): number | null => {
  if (s.manualOffline) return null;
  if (s.consecutiveFailures > 0 && s.consecutiveFailures < FAILURES_TO_OFFLINE) return CONFIRM_DELAY_MS;
  return s.probeReachable ? ONLINE_PROBE_MS : OFFLINE_PROBE_MS;
};


export interface ConnectivityPrefs {
  readonly manualOffline: boolean;
  readonly knownServerId: string | null;
}

export const prefsOf = (s: ConnectivityState): ConnectivityPrefs => ({
  manualOffline: s.manualOffline,
  knownServerId: s.knownServerId,
});

export const parsePrefs = (raw: unknown): ConnectivityPrefs => {
  if (!isRecord(raw)) return { manualOffline: false, knownServerId: null };
  return {
    manualOffline: raw.manualOffline === true,
    knownServerId: typeof raw.knownServerId === 'string' ? raw.knownServerId : null,
  };
};
