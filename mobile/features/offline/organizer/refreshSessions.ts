/**
 * Fetching prepared organizer sessions. Read-only endpoints only: the session
 * list is GET /buckets/sessions/active and each session is GET
 * /buckets/sessions/{id} (never the create-or-resume POST, which can create
 * or park sessions). Track metadata comes from /tracks/lookup in chunks.
 * A session whose fetch fails keeps its previous file and meta.
 */
import type { ActiveSessionSummary, BucketSession, TrackName } from '@music-minion/shared';
import { judgeFetch, type FetchWindow } from '../outbox/appliedJournal';
import type { OutboxLog } from '../outbox/outboxTypes';
import { appliedOps, applyOps } from './projection';
import {
  LOOKUP_CHUNK_SIZE,
  SESSION_SNAPSHOT_SCHEMA_VERSION,
  chunk,
  parseSession,
  pruneUnselectedSessions,
  sessionFile,
  sessionMetaOf,
  sessionTrackIdSet,
  trackFromLookup,
  tracksById,
  withSessionMeta,
  type OrganizerIndex,
  type PreparedSession,
} from './sessionSnapshot';

export interface SessionRefreshDeps {
  readonly listActiveSessions: () => Promise<readonly ActiveSessionSummary[]>;
  readonly fetchSession: (sessionId: string) => Promise<unknown>;
  readonly lookupTracks: (ids: readonly number[]) => Promise<readonly TrackName[]>;
  readonly writeFile: (name: string, value: unknown) => Promise<void>;
  readonly deleteFile: (name: string) => Promise<void>;
  readonly now: () => number;
  /** The outbox file right now (journal + in-flight entries; not the UI mirror) for the freshness check. */
  readonly getOutboxLog: () => Promise<OutboxLog>;
  /** Drop applied-journal records the written session file already shows. */
  readonly ackApplied: (ids: readonly string[]) => Promise<void>;
}

export interface SessionRefreshOutcome {
  readonly index: OrganizerIndex;
  readonly active: readonly ActiveSessionSummary[];
  readonly prepared: readonly PreparedSession[];
  /** sessionId -> error text, for sessions that kept their old snapshot. */
  readonly errors: Readonly<Record<string, string>>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Default selection: the most recently opened active session (list is newest-first). */
export const defaultSessionSelection = (active: readonly ActiveSessionSummary[]): string[] =>
  active.length > 0 ? [active[0].id] : [];

export const fetchTrackMeta = async (deps: SessionRefreshDeps, ids: readonly number[]): Promise<TrackName[]> => {
  const out: TrackName[] = [];
  for (const part of chunk(ids, LOOKUP_CHUNK_SIZE)) out.push(...(await deps.lookupTracks(part)));
  return out;
};

const fetchParsedSession = async (deps: SessionRefreshDeps, sessionId: string): Promise<BucketSession> => {
  const session = parseSession(await deps.fetchSession(sessionId));
  if (!session || session.id !== sessionId) throw new Error(`organizer session ${sessionId}: unexpected response shape`);
  return session;
};

export const sessionEntityKey = (sessionId: string): string => `session:${sessionId}`;

/**
 * Write a fetched copy of a session only when it is provably consistent with
 * this phone's writes (judgeFetch). Applied writes the copy predates are
 * folded in (assign/unassign are idempotent), then every journal record for
 * the session is acked: the file now shows them all.
 */
export const writeFetchedSession = async (deps: SessionRefreshDeps, prepared: PreparedSession, w: FetchWindow): Promise<PreparedSession> => {
  const verdict = judgeFetch(await deps.getOutboxLog(), prepared.serverId, sessionEntityKey(prepared.sessionId), w);
  if (verdict.kind === 'reject') throw new Error(`organizer session ${prepared.sessionId} kept: ${verdict.reason}`);
  const next = { ...prepared, session: applyOps(prepared.session, appliedOps(verdict.excluded)) };
  await deps.writeFile(sessionFile(prepared.sessionId), next);
  await deps.ackApplied([...verdict.included, ...verdict.excluded].map((r) => r.id));
  return next;
};

/** Fetch one session + its track metadata, then write its file (if fresh enough). */
export const refreshSession = async (deps: SessionRefreshDeps, sessionId: string, serverId: string, playlistName: string): Promise<PreparedSession> => {
  const startedAt = deps.now();
  const session = await fetchParsedSession(deps, sessionId);
  const names = await fetchTrackMeta(deps, sessionTrackIdSet(session));
  const prepared: PreparedSession = {
    schemaVersion: SESSION_SNAPSHOT_SCHEMA_VERSION,
    sessionId,
    playlistId: session.playlist_id,
    playlistName,
    serverId,
    fetchedAt: deps.now(),
    session,
    tracks: tracksById(names.map(trackFromLookup)),
  };
  return writeFetchedSession(deps, prepared, { startedAt, endedAt: prepared.fetchedAt });
};

const playlistNameFor = (id: string, active: readonly ActiveSessionSummary[], index: OrganizerIndex): string =>
  active.find((s) => s.id === id)?.playlist_name ?? index.meta[id]?.playlistName ?? 'Playlist';

const deleteSessionFiles = async (deps: SessionRefreshDeps, ids: readonly string[]): Promise<void> => {
  for (const id of ids) await deps.deleteFile(sessionFile(id));
};

type EachOutcome = Omit<SessionRefreshOutcome, 'active'>;

const refreshEach = async (
  deps: SessionRefreshDeps, start: OrganizerIndex, ids: readonly string[], serverId: string, active: readonly ActiveSessionSummary[],
): Promise<EachOutcome> => {
  let index = start;
  const errors: Record<string, string> = {};
  const prepared: PreparedSession[] = [];
  for (const id of ids) {
    try {
      const p = await refreshSession(deps, id, serverId, playlistNameFor(id, active, index));
      prepared.push(p);
      index = withSessionMeta(index, sessionMetaOf(p));
    } catch (err) {
      errors[id] = errorText(err);
    }
  }
  return { index, prepared, errors };
};

/** Refresh every selected session (or just `only`), then drop unselected files. */
export const refreshSelectedSessions = async (
  deps: SessionRefreshDeps,
  start: OrganizerIndex,
  serverId: string,
  only?: readonly string[],
): Promise<SessionRefreshOutcome> => {
  const active = await deps.listActiveSessions();
  const resolved: OrganizerIndex = start.selection !== null ? start : { ...start, selection: defaultSessionSelection(active) };
  const selected = resolved.selection ?? [];
  const ids = only ? selected.filter((x) => only.includes(x)) : selected;
  const { index, prepared, errors } = await refreshEach(deps, resolved, ids, serverId, active);
  const pruned = pruneUnselectedSessions(index);
  await deleteSessionFiles(deps, pruned.removed);
  return { index: pruned.index, active, prepared, errors };
};

/**
 * A fresher server copy of a prepared session (the live organizer query):
 * keep the stored track metadata, replace the session, re-stamp fetchedAt.
 * Tracks new to the session have no name until the next full refresh.
 */
export const withLiveSession = (prev: PreparedSession, session: BucketSession, fetchedAt: number): PreparedSession => ({
  ...prev,
  playlistId: session.playlist_id,
  session,
  fetchedAt,
});
