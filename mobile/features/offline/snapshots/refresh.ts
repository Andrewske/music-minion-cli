/**
 * Refreshing the selected snapshots. All I/O comes in through `RefreshDeps`,
 * so the selection/refresh/prune rules are unit-tested without the network.
 * A playlist whose fetch fails keeps its previous files and meta.
 */
import {
  SNAPSHOT_SCHEMA_VERSION,
  TRACKS_PAGE_SIZE,
  comparisonFile,
  defaultSelection,
  metaOf,
  playlistFile,
  pruneUnselected,
  withMeta,
  withSelection,
  type PlaylistSnapshot,
  type PlaylistSummary,
  type SnapshotIndex,
  type SnapshotTrack,
  type StoredComparisonSnapshot,
  type WireComparisonSnapshot,
} from './snapshots';
import { judgeFetch, type FetchWindow } from '../outbox/appliedJournal';
import type { OutboxLog } from '../outbox/outboxTypes';
import type { SnapshotReads } from '../connectivity/pinnedReads';
import { isServerChangedError, serverChangedError } from '../connectivity/serverTarget';

export interface TracksPageTrack {
  readonly id: number;
  readonly title: string;
  readonly artist?: string | null;
  readonly duration?: number | null;
  readonly library_relpath?: string | null;
}

export interface TracksPage {
  readonly playlist_name: string;
  readonly tracks: readonly TracksPageTrack[];
  readonly hasMore?: boolean;
}

/** Outbox access a snapshot writer needs (freshness check, acks, coverage). */
export interface JournalDeps {
  /** The outbox file right now (journal + in-flight entries; not the UI mirror) for the freshness check. */
  readonly getOutboxLog: () => Promise<OutboxLog>;
  /** Drop applied-journal records the written snapshot already shows. */
  readonly ackApplied: (ids: readonly string[]) => Promise<void>;
  /** The outbox's applied mark; captured right before a fetch's first request. */
  readonly appliedMark: () => Promise<number>;
  /** A snapshot of `entityKey` read at `readMark` restores coverage the journal cap dropped. */
  readonly clearCoverage: (serverId: string, entityKey: string, readMark: number) => Promise<void>;
}

/**
 * One refresh run, pinned to one server: the reads go to the client built
 * for the validated server, and `currentServerId` re-checks the validated
 * identity before anything is written (a switch mid-run discards the result).
 */
export interface RefreshDeps extends SnapshotReads, JournalDeps {
  /** The validated server right now (null offline); every write needs it to still be the run's server. */
  readonly currentServerId: () => string | null;
  readonly writeFile: (name: string, value: unknown) => Promise<void>;
  readonly deleteFile: (name: string) => Promise<void>;
  readonly now: () => number;
}

export interface RefreshOutcome {
  readonly index: SnapshotIndex;
  /** playlistId -> error text, for playlists that kept their old snapshot. */
  readonly errors: Readonly<Record<number, string>>;
}

/** Safety stop: 200 pages x 500 tracks is far past any real playlist. */
const MAX_PAGES = 200;

const toTrack = (t: TracksPageTrack): SnapshotTrack => ({
  id: t.id,
  title: t.title,
  artist: t.artist ?? null,
  duration: t.duration ?? null,
  libraryRelpath: t.library_relpath ?? null,
});

export const fetchAllTracks = async (deps: RefreshDeps, id: number): Promise<{ name: string; tracks: SnapshotTrack[] }> => {
  const tracks: SnapshotTrack[] = [];
  let name = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await deps.fetchTracksPage(id, tracks.length, TRACKS_PAGE_SIZE);
    name = res.playlist_name;
    tracks.push(...res.tracks.map(toTrack));
    if (!res.hasMore || res.tracks.length === 0) return { name, tracks };
  }
  throw new Error(`playlist ${id}: more than ${MAX_PAGES} pages of tracks`);
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const parseComparisonSnapshot = (raw: unknown, id: number): WireComparisonSnapshot => {
  if (!isRecord(raw) || raw.playlistId !== id || !Array.isArray(raw.tracks) || !Array.isArray(raw.comparedPairs)) {
    throw new Error(`comparison snapshot for playlist ${id}: unexpected shape`);
  }
  return raw as unknown as WireComparisonSnapshot;
};

/** A stored comparison file: the wire snapshot + the server it was stamped with. */
export const parseStoredComparison = (raw: unknown, id: number): { snapshot: WireComparisonSnapshot; serverId: string } => {
  const snapshot = parseComparisonSnapshot(raw, id);
  if (!isRecord(raw) || typeof raw.serverId !== 'string') throw new Error(`comparison snapshot for playlist ${id}: no server_id stamp`);
  return { snapshot, serverId: raw.serverId };
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Throws a server-changed error unless `serverId` is still the validated server. */
export const assertCurrent = (deps: Pick<RefreshDeps, 'currentServerId'>, serverId: string, where: string): void => {
  const now = deps.currentServerId();
  if (now !== serverId) throw serverChangedError(where, serverId, now);
};

export const playlistEntityKey = (id: number): string => `playlist:${id}`;

export interface PlaylistRefresh {
  readonly playlist: PlaylistSnapshot;
  /** Set when the comparison snapshot was kept (a vote may or may not be in the fetched one). */
  readonly comparisonError: string | null;
}

/**
 * The comparison file is written only when the fetch is provably consistent
 * with this phone's votes (judgeFetch); otherwise the old file + journal stay.
 * Votes the new file already shows are acked after it is on disk.
 */
const writeComparison = async (deps: RefreshDeps, id: number, comparison: StoredComparisonSnapshot, w: FetchWindow): Promise<string | null> => {
  const key = playlistEntityKey(id);
  const verdict = judgeFetch(await deps.getOutboxLog(), comparison.serverId, key, w);
  if (verdict.kind === 'reject') return `comparison data kept: ${verdict.reason}`;
  assertCurrent(deps, comparison.serverId, `comparison snapshot ${id}`);
  await deps.writeFile(comparisonFile(id), comparison);
  await deps.ackApplied(verdict.included.map((r) => r.id));
  if (w.appliedMark !== undefined) await deps.clearCoverage(comparison.serverId, key, w.appliedMark);
  return null;
};

/** Fetch both snapshots first, then write: a failure leaves the old pair intact. */
export const refreshPlaylist = async (deps: RefreshDeps, id: number, serverId: string): Promise<PlaylistRefresh> => {
  const appliedMark = await deps.appliedMark();
  const startedAt = deps.now();
  const [{ name, tracks }, rawComparison] = await Promise.all([fetchAllTracks(deps, id), deps.fetchComparisonSnapshot(id)]);
  const fetchedAt = deps.now();
  const stamp = { schemaVersion: SNAPSHOT_SCHEMA_VERSION, serverId, fetchedAt };
  const playlist: PlaylistSnapshot = { ...stamp, playlistId: id, name, tracks };
  const comparison: StoredComparisonSnapshot = { ...parseComparisonSnapshot(rawComparison, id), ...stamp };
  assertCurrent(deps, serverId, `playlist snapshot ${id}`);
  await deps.writeFile(playlistFile(id), playlist);
  return { playlist, comparisonError: await writeComparison(deps, id, comparison, { startedAt, endedAt: fetchedAt, appliedMark }) };
};

/** Selection falls back to the default (2026 + pinned) the first time. */
export const resolveSelection = async (deps: RefreshDeps, index: SnapshotIndex): Promise<SnapshotIndex> =>
  index.selection !== null ? index : withSelection(index, defaultSelection(await deps.listPlaylists()));

const deleteSnapshotFiles = async (deps: RefreshDeps, ids: readonly number[]): Promise<void> => {
  for (const id of ids) {
    await deps.deleteFile(playlistFile(id));
    await deps.deleteFile(comparisonFile(id));
  }
};

/** Refresh every selected playlist (or just `only`, when given), then drop unselected files. */
export const refreshSelected = async (
  deps: RefreshDeps,
  start: SnapshotIndex,
  serverId: string,
  only?: readonly number[],
): Promise<RefreshOutcome> => {
  let index = await resolveSelection(deps, start);
  const errors: Record<number, string> = {};
  const selected = index.selection ?? [];
  for (const id of only ? selected.filter((x) => only.includes(x)) : selected) {
    try {
      const out = await refreshPlaylist(deps, id, serverId);
      index = withMeta(index, metaOf(out.playlist));
      if (out.comparisonError !== null) errors[id] = out.comparisonError;
    } catch (err) {
      if (isServerChangedError(err)) throw err; // the whole run's data is suspect
      errors[id] = errorText(err);
    }
  }
  assertCurrent(deps, serverId, 'snapshot refresh');
  const pruned = pruneUnselected(index);
  await deleteSnapshotFiles(deps, pruned.removed);
  return { index: pruned.index, errors };
};
