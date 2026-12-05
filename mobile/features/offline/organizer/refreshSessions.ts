/**
 * Fetching prepared organizer sessions. Read-only endpoints only: the session
 * list is GET /buckets/sessions/active and each session is GET
 * /buckets/sessions/{id} (never the create-or-resume POST, which can create
 * or park sessions). Track metadata comes from /tracks/lookup in chunks.
 * A session whose fetch fails keeps its previous file and meta, except a 404:
 * the session was deleted on the server, so it leaves the selection and its
 * file goes (otherwise every refresh 404s forever). Its pending outbox
 * entries are untouched and stay visible under Sync issues.
 */
import { ApiError } from '@music-minion/shared';
import type { ActiveSessionSummary, BucketSession, TrackName } from '@music-minion/shared';
import { judgeFetch, type FetchWindow } from '../outbox/appliedJournal';
import type { SessionReads } from '../connectivity/pinnedReads';
import { isServerChangedError } from '../connectivity/serverTarget';
import { assertCurrent, type JournalDeps } from '../snapshots/refresh';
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

/** One refresh run pinned to one server (see snapshots/refresh.ts RefreshDeps). */
export interface SessionRefreshDeps extends SessionReads, JournalDeps {
  /** The validated server right now; every write needs it to still be the session's server. */
  readonly currentServerId: () => string | null;
  readonly writeFile: (name: string, value: unknown) => Promise<void>;
  readonly deleteFile: (name: string) => Promise<void>;
  readonly now: () => number;
}

export interface SessionRefreshOutcome {
  readonly index: OrganizerIndex;
  readonly active: readonly ActiveSessionSummary[];
  readonly prepared: readonly PreparedSession[];
  /** sessionId -> error text, for sessions that kept their old snapshot. */
  readonly errors: Readonly<Record<string, string>>;
  /** Sessions the server no longer has (404): dropped from the selection. */
  readonly gone: readonly string[];
}

const isNotFound = (err: unknown): boolean => err instanceof ApiError && err.status === 404;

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
/** What writing a fetched copy needs (no reads: a live copy was fetched elsewhere). */
export type SessionWriteDeps = Pick<SessionRefreshDeps, 'getOutboxLog' | 'ackApplied' | 'clearCoverage' | 'currentServerId' | 'writeFile'>;

export const writeFetchedSession = async (deps: SessionWriteDeps, prepared: PreparedSession, w: FetchWindow): Promise<PreparedSession> => {
  const key = sessionEntityKey(prepared.sessionId);
  const verdict = judgeFetch(await deps.getOutboxLog(), prepared.serverId, key, w);
  if (verdict.kind === 'reject') throw new Error(`organizer session ${prepared.sessionId} kept: ${verdict.reason}`);
  assertCurrent(deps, prepared.serverId, `organizer session ${prepared.sessionId}`);
  const next = { ...prepared, session: applyOps(prepared.session, appliedOps(verdict.excluded)) };
  await deps.writeFile(sessionFile(prepared.sessionId), next);
  await deps.ackApplied([...verdict.included, ...verdict.excluded].map((r) => r.id));
  if (w.appliedMark !== undefined) await deps.clearCoverage(prepared.serverId, key, w.appliedMark);
  return next;
};

/** Fetch one session + its track metadata, then write its file (if fresh enough). */
export const refreshSession = async (deps: SessionRefreshDeps, sessionId: string, serverId: string, playlistName: string): Promise<PreparedSession> => {
  const appliedMark = await deps.appliedMark();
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
  return writeFetchedSession(deps, prepared, { startedAt, endedAt: prepared.fetchedAt, appliedMark });
};

const playlistNameFor = (id: string, active: readonly ActiveSessionSummary[], index: OrganizerIndex): string =>
  active.find((s) => s.id === id)?.playlist_name ?? index.meta[id]?.playlistName ?? 'Playlist';

const deleteSessionFiles = async (deps: SessionRefreshDeps, ids: readonly string[]): Promise<void> => {
  for (const id of ids) await deps.deleteFile(sessionFile(id));
};

type EachOutcome = Omit<SessionRefreshOutcome, 'active'>;

/** Take deleted sessions out of the selection; pruning then drops their meta and files. */
export const withoutSessions = (index: OrganizerIndex, gone: readonly string[]): OrganizerIndex =>
  gone.length === 0 || index.selection === null ? index : { ...index, selection: index.selection.filter((id) => !gone.includes(id)) };

const refreshEach = async (
  deps: SessionRefreshDeps, start: OrganizerIndex, ids: readonly string[], serverId: string, active: readonly ActiveSessionSummary[],
): Promise<EachOutcome> => {
  let index = start;
  const errors: Record<string, string> = {};
  const prepared: PreparedSession[] = [];
  const gone: string[] = [];
  for (const id of ids) {
    try {
      const p = await refreshSession(deps, id, serverId, playlistNameFor(id, active, index));
      prepared.push(p);
      index = withSessionMeta(index, sessionMetaOf(p));
    } catch (err) {
      if (isServerChangedError(err)) throw err;
      if (isNotFound(err)) gone.push(id);
      else errors[id] = errorText(err);
    }
  }
  return { index: withoutSessions(index, gone), prepared, errors, gone };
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
  const { index, prepared, errors, gone } = await refreshEach(deps, resolved, ids, serverId, active);
  assertCurrent(deps, serverId, 'organizer refresh');
  const pruned = pruneUnselectedSessions(index);
  await deleteSessionFiles(deps, pruned.removed);
  return { index: pruned.index, active, prepared, errors, gone };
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
