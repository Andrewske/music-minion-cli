/**
 * Which server copy of the session the organizer projects over: the live
 * query while the API is reachable, otherwise the fresher of the cached live
 * copy and the prepared snapshot for the route's session.
 */
import type { BucketSession } from '@music-minion/shared';
import type { PreparedSession } from './sessionSnapshot';

export type BaseSource = 'live' | 'prepared';

export interface LiveCopy {
  readonly session: BucketSession;
  /** React Query dataUpdatedAt (ms). */
  readonly updatedAt: number;
}

export interface BaseInput {
  readonly reachable: boolean;
  readonly routeSessionId: string;
  readonly live: LiveCopy | null;
  readonly prepared: PreparedSession | null;
}

export interface BaseChoice {
  readonly session: BucketSession;
  readonly source: BaseSource;
  /** When this copy left the server (ms). */
  readonly asOf: number;
}

const fromLive = (live: LiveCopy): BaseChoice => ({ session: live.session, source: 'live', asOf: live.updatedAt });
const fromPrepared = (p: PreparedSession): BaseChoice => ({ session: p.session, source: 'prepared', asOf: p.fetchedAt });

export const chooseBase = ({ reachable, routeSessionId, live, prepared }: BaseInput): BaseChoice | null => {
  if (reachable && live) return fromLive(live);
  const liveHere = live && live.session.id === routeSessionId ? live : null;
  const prepHere = prepared && prepared.sessionId === routeSessionId ? prepared : null;
  if (liveHere && prepHere) return liveHere.updatedAt >= prepHere.fetchedAt ? fromLive(liveHere) : fromPrepared(prepHere);
  if (liveHere) return fromLive(liveHere);
  if (prepHere) return fromPrepared(prepHere);
  return live ? fromLive(live) : null;
};
