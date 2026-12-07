/**
 * The organizer's live query. Once a session is open its refetches use the
 * read-only GET /buckets/sessions/{id}: reconciling a settled write
 * invalidates this query, and the create-or-resume POST would be a write
 * (it can create or park sessions). Only a session that is no longer active
 * (finished/discarded elsewhere) falls back to create-or-resume, which is
 * what the screen did to open it in the first place.
 *
 * Every fetch is pinned to the server validated when it starts (a client
 * for that target's URL) and returns that server's id with the copy, so a
 * cached copy shown offline, and commands built from it, keep their origin.
 * The window carries the outbox's applied mark taken before the request: a
 * response that may predate a change this phone already folded in (or that
 * landed during the GET) is fetched again instead of being shown.
 */
import type { BucketSession } from '@music-minion/shared';
import { judgeFetch, type FetchWindow } from '../outbox/appliedJournal';
import type { OutboxLog } from '../outbox/outboxTypes';
import type { LiveSessionCalls } from '../connectivity/pinnedReads';
import type { ServerTarget } from '../connectivity/serverTarget';
import { sessionEntityKey } from './refreshSessions';

export interface LiveSessionDeps {
  readonly getTarget: () => ServerTarget | null;
  readonly callsFor: (target: ServerTarget) => LiveSessionCalls;
  readonly appliedMark: () => Promise<number>;
  readonly getOutboxLog: () => Promise<OutboxLog>;
  readonly now: () => number;
}

/** A GET's fetch window plus the server it was read from. */
export interface LiveWindow extends FetchWindow {
  readonly serverId: string;
}

export interface LiveFetch {
  readonly session: BucketSession;
  /** The server this copy came from. */
  readonly serverId: string;
  /** Set for a GET: when the copy was fetched (for the prepared file's freshness check). */
  readonly window: LiveWindow | null;
}

/** Extra GETs when a response is provably older than what this phone already knows. */
export const STALE_RETRIES = 2;

type Get = { readonly session: BucketSession; readonly window: LiveWindow };

const getOnce = async (deps: LiveSessionDeps, calls: LiveSessionCalls, serverId: string, openId: string): Promise<Get> => {
  const appliedMark = await deps.appliedMark();
  const startedAt = deps.now();
  const session = await calls.getSession(openId);
  return { session, window: { startedAt, endedAt: deps.now(), appliedMark, serverId } };
};

/** A write in flight is covered by the projection; a settled or landed one means this copy is behind. */
const isBehind = async (deps: LiveSessionDeps, got: Get): Promise<boolean> => {
  const verdict = judgeFetch(await deps.getOutboxLog(), got.window.serverId, sessionEntityKey(got.session.id), got.window);
  return verdict.kind === 'reject' && verdict.code !== 'in_flight';
};

/** `openId`: the session in the cache, else the route's. */
export const fetchLiveSession = async (deps: LiveSessionDeps, openId: string, playlistId: number): Promise<LiveFetch> => {
  const target = deps.getTarget();
  if (target === null) throw new Error(`organizer session ${openId}: no validated server to fetch it from`);
  const calls = deps.callsFor(target);
  let got = await getOnce(deps, calls, target.serverId, openId);
  for (let i = 0; i < STALE_RETRIES && got.session.status === 'active' && (await isBehind(deps, got)); i += 1) {
    got = await getOnce(deps, calls, target.serverId, openId);
  }
  if (got.session.status === 'active') return { ...got, serverId: target.serverId };
  return { session: await calls.createOrResume(playlistId), serverId: target.serverId, window: null };
};
