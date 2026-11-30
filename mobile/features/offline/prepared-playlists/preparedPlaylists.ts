/**
 * Browsing and playing prepared playlists offline (plan Phase 2, "Playlists
 * list / playlist tracks: Yes (prepared)"). Pure: screens feed in the snapshot
 * index, the local file lookup, connectivity and an rng.
 */
import type { PlayContext, Track } from '@music-minion/shared';
import { offlinePickerPlaylists, type OfflinePickerPlaylist } from '../../comparison/comparisonMode';
import type { ConnectivityState } from '../connectivity/connectivity';
import { isApiReachable } from '../connectivity/connectivity';
import type { SnapshotIndex } from '../snapshots/snapshots';

export type RelpathLookup = (relpath: string | null) => string | null;
export type HomeView = 'online' | 'offline';
export type PlayMode = 'inOrder' | 'shuffle';

export interface PreparedTrackRow {
  readonly track: Track;
  readonly onDevice: boolean;
}

export interface PreparedPlay {
  readonly startTrack: Track;
  readonly context: PlayContext;
  readonly tracks: readonly Track[];
}

/**
 * Offline Home once we know the API is gone: the manual toggle, or a probe
 * has run and failed. Before the first probe answers, stay on the online
 * view so an online launch doesn't flash the offline list.
 */
export const selectHomeView = (s: ConnectivityState): HomeView => {
  if (isApiReachable(s)) return 'online';
  return s.manualOffline || s.lastProbeAt !== null ? 'offline' : 'online';
};

/** Prepared playlists in selection order (Prepare screen order), then by name. */
export const preparedPlaylistRows = (index: SnapshotIndex, lookup: RelpathLookup): OfflinePickerPlaylist[] => {
  const order = new Map((index.selection ?? []).map((id, i) => [id, i] as const));
  const rank = (id: number): number => order.get(id) ?? Number.MAX_SAFE_INTEGER;
  return offlinePickerPlaylists(index, lookup).sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
};

export const preparedTrackRows = (tracks: readonly Track[], lookup: RelpathLookup): PreparedTrackRow[] =>
  tracks.map((track) => ({ track, onDevice: (track.library_relpath ?? null) !== null && lookup(track.library_relpath ?? null) !== null }));

export const playableTracks = (rows: readonly PreparedTrackRow[]): Track[] => rows.filter((r) => r.onDevice).map((r) => r.track);

/** Fisher-Yates over a copy; `rng` returns [0, 1). */
export const shuffleTracks = <T>(items: readonly T[], rng: () => number): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
};

/** Same context the server player gets for a playlist, so play.record carries playlistId. */
export const playlistContext = (playlistId: number, shuffle: boolean): PlayContext => ({
  type: 'playlist',
  playlist_id: playlistId,
  shuffle,
});

/**
 * Play/Shuffle: on-device tracks only. Shuffle pre-orders the queue (the
 * local player's direct start is unshuffled). Null when nothing is playable.
 */
export const buildPreparedPlay = (
  playlistId: number,
  rows: readonly PreparedTrackRow[],
  mode: PlayMode,
  rng: () => number,
): PreparedPlay | null => {
  const playable = playableTracks(rows);
  const tracks = mode === 'shuffle' ? shuffleTracks(playable, rng) : playable;
  const startTrack = tracks[0];
  if (!startTrack) return null;
  return { startTrack, context: playlistContext(playlistId, mode === 'shuffle'), tracks };
};

/** Tap a row: play from it, in playlist order, through the on-device tracks. Null if it isn't on device. */
export const buildPlayFromRow = (playlistId: number, rows: readonly PreparedTrackRow[], trackId: number): PreparedPlay | null => {
  const playable = playableTracks(rows);
  const startTrack = playable.find((t) => t.id === trackId);
  if (!startTrack) return null;
  return { startTrack, context: playlistContext(playlistId, false), tracks: playable };
};
