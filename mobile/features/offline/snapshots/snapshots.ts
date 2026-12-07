/**
 * Prepared offline data (plan Phase 2 step 2, Phase 4c prepare): per selected
 * playlist, its track list and its comparison snapshot, each stamped with
 * fetchedAt and the server_id it came from. Pure functions; I/O is injected.
 */
import type { ComparisonSnapshot, PlaylistRating } from '../comparisons/comparisons';

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const DEFAULT_PLAYLIST_NAME = '2026';
export const TRACKS_PAGE_SIZE = 500;

export interface PlaylistSummary {
  readonly id: number;
  readonly name: string;
  readonly pin_order: number | null;
}

export interface SnapshotTrack {
  readonly id: number;
  readonly title: string;
  readonly artist: string | null;
  /** Seconds; optional so snapshots written before it was added still parse. */
  readonly duration?: number | null;
  readonly libraryRelpath: string | null;
}

export interface PlaylistSnapshot {
  readonly schemaVersion: number;
  readonly playlistId: number;
  readonly name: string;
  readonly serverId: string;
  readonly fetchedAt: number;
  readonly tracks: readonly SnapshotTrack[];
}

/** `GET /comparisons/offline-snapshot` track row (camelCase on the wire). */
export interface WireComparisonTrack {
  readonly id: number;
  readonly title: string;
  readonly artist: string | null;
  readonly libraryRelpath: string | null;
  readonly rating: number;
  readonly comparisonCount: number;
  readonly wins: number;
  readonly losses: number;
  readonly hasRating: boolean;
}

export interface WireComparisonSnapshot {
  readonly playlistId: number;
  readonly revision: string;
  readonly generatedAt: string;
  readonly tracks: readonly WireComparisonTrack[];
  readonly comparedPairs: readonly (readonly [number, number])[];
}

export interface StoredComparisonSnapshot extends WireComparisonSnapshot {
  readonly schemaVersion: number;
  readonly serverId: string;
  readonly fetchedAt: number;
}

/** Small per-playlist summary kept in the index file (drives the Prepare screen). */
export interface SnapshotMeta {
  readonly playlistId: number;
  readonly name: string;
  readonly serverId: string;
  readonly fetchedAt: number;
  readonly relpaths: readonly (string | null)[];
}

export interface SnapshotIndex {
  readonly schemaVersion: number;
  /** null until the first refresh picks the default selection. */
  readonly selection: readonly number[] | null;
  readonly meta: Readonly<Record<string, SnapshotMeta>>;
}

export const EMPTY_INDEX: SnapshotIndex = { schemaVersion: SNAPSHOT_SCHEMA_VERSION, selection: null, meta: {} };

export const playlistFile = (id: number): string => `playlist-${id}.json`;
export const comparisonFile = (id: number): string => `comparison-${id}.json`;
export const INDEX_FILE = 'snapshots-index.json';

/** Default: the playlist named "2026" plus every pinned playlist, pinned order first. */
export const defaultSelection = (playlists: readonly PlaylistSummary[]): number[] => {
  const pinned = playlists
    .filter((p) => p.pin_order !== null)
    .sort((a, b) => (a.pin_order ?? 0) - (b.pin_order ?? 0))
    .map((p) => p.id);
  const named = playlists.filter((p) => p.name === DEFAULT_PLAYLIST_NAME).map((p) => p.id);
  return [...new Set([...named, ...pinned])];
};

export const toggleSelection = (selection: readonly number[], id: number): number[] =>
  selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id];

export const withSelection = (index: SnapshotIndex, selection: readonly number[]): SnapshotIndex => ({
  ...index,
  selection: [...selection],
});

/** Keep meta only for selected playlists; returns the ids whose files should go. */
export const pruneUnselected = (index: SnapshotIndex): { index: SnapshotIndex; removed: number[] } => {
  const keep = new Set(index.selection ?? []);
  const removed = Object.values(index.meta).map((m) => m.playlistId).filter((id) => !keep.has(id));
  const meta = Object.fromEntries(Object.entries(index.meta).filter(([, m]) => keep.has(m.playlistId)));
  return { index: { ...index, meta }, removed };
};

export const withMeta = (index: SnapshotIndex, meta: SnapshotMeta): SnapshotIndex => ({
  ...index,
  meta: { ...index.meta, [String(meta.playlistId)]: meta },
});

export const metaOf = (snap: PlaylistSnapshot): SnapshotMeta => ({
  playlistId: snap.playlistId,
  name: snap.name,
  serverId: snap.serverId,
  fetchedAt: snap.fetchedAt,
  relpaths: snap.tracks.map((t) => t.libraryRelpath),
});

/** "x of y on device" for one snapshot. */
export const onDeviceCount = (relpaths: readonly (string | null)[], lookup: (relpath: string | null) => string | null): number =>
  relpaths.filter((r) => r !== null && lookup(r) !== null).length;

const toRating = (t: WireComparisonTrack): PlaylistRating => ({
  rating: t.rating,
  comparisonCount: t.comparisonCount,
  wins: t.wins,
  losses: t.losses,
});

/** Stored wire snapshot -> the pair picker's input. Tracks without a rating row get no entry. */
export const toComparisonSnapshot = (snap: WireComparisonSnapshot): ComparisonSnapshot => ({
  playlistId: snap.playlistId,
  trackIds: snap.tracks.map((t) => t.id),
  ratings: Object.fromEntries(snap.tracks.filter((t) => t.hasRating).map((t) => [t.id, toRating(t)])),
  comparedPairs: snap.comparedPairs,
});
