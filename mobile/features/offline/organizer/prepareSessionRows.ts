/**
 * Rows for the Prepare offline "Organizer sessions" section and the offline
 * organizer picker. Pure: active sessions from the server (when known) plus
 * every prepared session (still listed offline or after it was parked).
 */
import type { ActiveSessionSummary, BucketSessionStatus } from '@music-minion/shared';
import { defaultSessionSelection } from './refreshSessions';
import type { OrganizerIndex, SessionMeta } from './sessionSnapshot';

export interface PreparedSessionRow {
  readonly sessionId: string;
  readonly playlistId: number;
  readonly playlistName: string;
  readonly name: string | null;
  readonly status: BucketSessionStatus;
  readonly fetchedAt: number;
}

export interface PrepareSessionRow {
  readonly sessionId: string;
  readonly playlistName: string;
  readonly name: string | null;
  readonly selected: boolean;
  readonly meta: SessionMeta | null;
  readonly error: string | null;
}

const toRow = (m: SessionMeta): PreparedSessionRow => ({
  sessionId: m.sessionId, playlistId: m.playlistId, playlistName: m.playlistName, name: m.name, status: m.status, fetchedAt: m.fetchedAt,
});

/** Prepared sessions, by playlist name. */
export const preparedSessionRows = (index: OrganizerIndex): PreparedSessionRow[] =>
  Object.values(index.meta).map(toRow).sort((a, b) => a.playlistName.localeCompare(b.playlistName));

const activeRow = (s: ActiveSessionSummary, selected: ReadonlySet<string>, index: OrganizerIndex, errors: Readonly<Record<string, string>>): PrepareSessionRow => ({
  sessionId: s.id, playlistName: s.playlist_name, name: s.name, selected: selected.has(s.id), meta: index.meta[s.id] ?? null, error: errors[s.id] ?? null,
});

/** Active sessions first (server order: newest opened), then prepared ones no longer active. */
export const prepareSessionRows = (
  active: readonly ActiveSessionSummary[],
  index: OrganizerIndex,
  errors: Readonly<Record<string, string>>,
): PrepareSessionRow[] => {
  const selected = new Set(index.selection ?? defaultSessionSelection(active));
  const rows = active.map((s) => activeRow(s, selected, index, errors));
  const listed = new Set(active.map((s) => s.id));
  const extra = Object.values(index.meta)
    .filter((m) => !listed.has(m.sessionId))
    .map((m): PrepareSessionRow => ({ sessionId: m.sessionId, playlistName: m.playlistName, name: m.name, selected: selected.has(m.sessionId), meta: m, error: errors[m.sessionId] ?? null }));
  return [...rows, ...extra];
};
