/**
 * The comparison screen's one online/offline switch, plus the offline
 * playlist picker rows. Pure: the screen feeds in store values.
 */
import type { PickerPlaylist } from '../playlists/playlistPicker';
import { onDeviceCount } from '../offline/snapshots/snapshots';
import type { SnapshotIndex, SnapshotMeta } from '../offline/snapshots/snapshots';

export type ComparisonView = 'online' | 'offline-picker' | 'offline-session';

export interface ComparisonViewInput {
  /** `isApiReachable`: false when the probe fails or the manual Offline toggle is on. */
  readonly apiReachable: boolean;
  readonly offlineSessionActive: boolean;
  /** An online session (comparing or complete) is on screen. */
  readonly onlineSessionActive: boolean;
}

/**
 * Sessions keep the mode they started in: an offline session stays local
 * after reconnect (its votes drain in the background), and an online session
 * that loses the API behaves as before (votes fail with a toast). Only the
 * picker follows reachability.
 */
export const selectComparisonView = (s: ComparisonViewInput): ComparisonView => {
  if (s.offlineSessionActive) return 'offline-session';
  if (s.apiReachable || s.onlineSessionActive) return 'online';
  return 'offline-picker';
};

export interface OfflinePickerPlaylist extends PickerPlaylist {
  readonly onDevice: number;
  readonly fetchedAt: number;
}

const toRow = (meta: SnapshotMeta, lookup: (relpath: string | null) => string | null): OfflinePickerPlaylist => ({
  id: meta.playlistId,
  name: meta.name,
  type: 'manual',
  track_count: meta.relpaths.length,
  library: 'local',
  pin_order: null,
  updated_at: new Date(meta.fetchedAt).toISOString(),
  onDevice: onDeviceCount(meta.relpaths, lookup),
  fetchedAt: meta.fetchedAt,
});

/** Prepared playlists (each refresh writes the comparison snapshot beside the track list). */
export const offlinePickerPlaylists = (
  index: SnapshotIndex,
  lookup: (relpath: string | null) => string | null,
): OfflinePickerPlaylist[] => Object.values(index.meta).map((m) => toRow(m, lookup));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const formatSnapshotAge = (fetchedAt: number, now: number): string => {
  const age = Math.max(0, now - fetchedAt);
  if (age < MINUTE) return 'just now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h ago`;
  return `${Math.floor(age / DAY)}d ago`;
};

/** "12 of 76 on device · prepared 3h ago" */
export const offlinePickerSubtitle = (row: OfflinePickerPlaylist, now: number): string =>
  `${row.onDevice} of ${row.track_count} on device · prepared ${formatSnapshotAge(row.fetchedAt, now)}`;
