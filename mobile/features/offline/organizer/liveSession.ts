/**
 * The organizer's live query. Once a session is open its refetches use the
 * read-only GET /buckets/sessions/{id}: reconciling a settled write
 * invalidates this query, and the create-or-resume POST would be a write
 * (it can create or park sessions). Only a session that is no longer active
 * (finished/discarded elsewhere) falls back to create-or-resume, which is
 * what the screen did to open it in the first place.
 */
import type { BucketSession } from '@music-minion/shared';
import type { FetchWindow } from '../outbox/appliedJournal';

export interface LiveSessionDeps {
  readonly getSession: (sessionId: string) => Promise<BucketSession>;
  readonly createOrResume: (playlistId: number) => Promise<BucketSession>;
  readonly now: () => number;
}

export interface LiveFetch {
  readonly session: BucketSession;
  /** Set for a GET: when the copy was fetched (for the prepared file's freshness check). */
  readonly window: FetchWindow | null;
}

/** `openId`: the session in the cache, else the route's. */
export const fetchLiveSession = async (deps: LiveSessionDeps, openId: string, playlistId: number): Promise<LiveFetch> => {
  const startedAt = deps.now();
  const session = await deps.getSession(openId);
  if (session.status === 'active') return { session, window: { startedAt, endedAt: deps.now() } };
  return { session: await deps.createOrResume(playlistId), window: null };
};
