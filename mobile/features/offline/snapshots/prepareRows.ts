/**
 * Rows for the Prepare offline screen: the server's playlist list when we have
 * it, plus any prepared playlist it doesn't show (offline: the list is empty).
 * Selected playlists come first.
 */
import { defaultSelection, type PlaylistSummary, type SnapshotIndex, type SnapshotMeta } from './snapshots';

export interface PrepareRow {
  readonly id: number;
  readonly name: string;
  readonly selected: boolean;
  readonly meta: SnapshotMeta | null;
  readonly error: string | null;
}

export const effectiveSelection = (index: SnapshotIndex, playlists: readonly PlaylistSummary[]): readonly number[] =>
  index.selection ?? defaultSelection(playlists);

export const prepareRows = (
  playlists: readonly PlaylistSummary[],
  index: SnapshotIndex,
  errors: Readonly<Record<number, string>>,
): PrepareRow[] => {
  const selected = new Set(effectiveSelection(index, playlists));
  const known = new Set(playlists.map((p) => p.id));
  const extra = Object.values(index.meta).filter((m) => !known.has(m.playlistId));
  const all = [...playlists.map((p) => ({ id: p.id, name: p.name })), ...extra.map((m) => ({ id: m.playlistId, name: m.name }))];
  const rows = all.map((p): PrepareRow => ({
    id: p.id,
    name: p.name,
    selected: selected.has(p.id),
    meta: index.meta[String(p.id)] ?? null,
    error: errors[p.id] ?? null,
  }));
  return [...rows.filter((r) => r.selected), ...rows.filter((r) => !r.selected)];
};
