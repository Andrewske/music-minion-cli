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

export interface RefreshDeps {
  readonly listPlaylists: () => Promise<readonly PlaylistSummary[]>;
  readonly fetchTracksPage: (playlistId: number, offset: number, limit: number) => Promise<TracksPage>;
  readonly fetchComparisonSnapshot: (playlistId: number) => Promise<unknown>;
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

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Fetch both snapshots first, then write both: a failure leaves the old pair intact. */
export const refreshPlaylist = async (deps: RefreshDeps, id: number, serverId: string): Promise<PlaylistSnapshot> => {
  const [{ name, tracks }, rawComparison] = await Promise.all([fetchAllTracks(deps, id), deps.fetchComparisonSnapshot(id)]);
  const fetchedAt = deps.now();
  const stamp = { schemaVersion: SNAPSHOT_SCHEMA_VERSION, serverId, fetchedAt };
  const playlist: PlaylistSnapshot = { ...stamp, playlistId: id, name, tracks };
  const comparison: StoredComparisonSnapshot = { ...parseComparisonSnapshot(rawComparison, id), ...stamp };
  await deps.writeFile(playlistFile(id), playlist);
  await deps.writeFile(comparisonFile(id), comparison);
  return playlist;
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
      index = withMeta(index, metaOf(await refreshPlaylist(deps, id, serverId)));
    } catch (err) {
      errors[id] = errorText(err);
    }
  }
  const pruned = pruneUnselected(index);
  await deleteSnapshotFiles(deps, pruned.removed);
  return { index: pruned.index, errors };
};
