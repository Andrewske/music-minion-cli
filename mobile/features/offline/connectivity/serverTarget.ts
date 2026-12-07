/**
 * A server one offline read or write run talks to: the identity a `/health`
 * probe validated together with the base URL that probe hit. Runs carry this
 * pair end to end and build their own client from `baseUrl`, so a server
 * switch mid-run (settings change, new default client) can't redirect them:
 * their reads still come from the server whose id they stamp.
 */
import { isApiReachable, type ConnectivityState } from './connectivity';

export interface ServerTarget {
  readonly serverId: string;
  /** API base URL (`.../api`) whose `/health` returned `serverId`. */
  readonly baseUrl: string;
}

/** The validated server while the API is reachable; null offline or before a probe with an id. */
export const reachableTarget = (s: ConnectivityState): ServerTarget | null =>
  isApiReachable(s) && s.serverId !== null && s.serverBaseUrl !== null ? { serverId: s.serverId, baseUrl: s.serverBaseUrl } : null;

/** True when the validated server a run should talk to is a different one now (including newly reachable). */
export const targetChanged = (prev: ServerTarget | null, next: ServerTarget | null): boolean =>
  next !== null && (prev === null || prev.serverId !== next.serverId || prev.baseUrl !== next.baseUrl);

/**
 * Drain + snapshot refresh are due: the reachable validated server changed
 * (offline -> online, or another server/URL validated while online).
 */
export const needsResync = (prev: ConnectivityState, next: ConnectivityState): boolean =>
  targetChanged(reachableTarget(prev), reachableTarget(next));

/** Message prefix of `serverChangedError`; callers match it to abort a whole run. */
export const SERVER_CHANGED = 'server changed';

export type ServerChangedError = Error & { readonly serverChanged: true };

export const serverChangedError = (where: string, serverId: string, now: string | null): ServerChangedError =>
  Object.assign(new Error(`${SERVER_CHANGED} during ${where}: fetched from ${serverId}, validated server is now ${now ?? 'unknown'}; result discarded`), {
    serverChanged: true as const,
  });

export const isServerChangedError = (err: unknown): err is ServerChangedError =>
  err instanceof Error && (err as Partial<ServerChangedError>).serverChanged === true;
