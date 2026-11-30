/**
 * One prepared playlist's track list, read from its snapshot file (no network,
 * so React Query's offline pause doesn't apply), plus local play actions.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Track } from '@music-minion/shared';
import { preparedPlaylistsPort } from '../features/local-player/dataLayerAdapters';
import {
  buildPlayFromRow, buildPreparedPlay, preparedTrackRows, type PlayMode, type PreparedPlay, type PreparedTrackRow,
} from '../features/offline/prepared-playlists/preparedPlaylists';
import { readJsonFile } from '../features/offline/storage/jsonFile';
import { useLocalLibraryStore } from '../stores/localLibraryStore';
import { playTracksLocally } from '../stores/localPlayer';

const prepared = preparedPlaylistsPort(readJsonFile);

type LoadState = { readonly status: 'loading' } | { readonly status: 'missing' } | { readonly status: 'ready'; readonly tracks: readonly Track[] };

export interface PreparedPlaylistView {
  readonly state: LoadState['status'];
  readonly rows: readonly PreparedTrackRow[];
  readonly playableCount: number;
  readonly play: (mode: PlayMode) => void;
  readonly playFrom: (trackId: number) => void;
}

const NO_TRACKS: readonly Track[] = [];

const start = (play: PreparedPlay | null): void => {
  if (play) void playTracksLocally(play.startTrack, play.context, play.tracks);
};

function useSnapshotTracks(playlistId: number): LoadState {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    void prepared.getPreparedPlaylist(playlistId).then((p) => {
      if (live) setState(p ? { status: 'ready', tracks: p.tracks } : { status: 'missing' });
    });
    return () => { live = false; };
  }, [playlistId]);
  return state;
}

export function usePreparedPlaylist(playlistId: number): PreparedPlaylistView {
  const state = useSnapshotTracks(playlistId);
  const lookup = useLocalLibraryStore((s) => s.lookup);
  const libraryIndex = useLocalLibraryStore((s) => s.index); // lookup is stable; recompute when the index changes
  const tracks = state.status === 'ready' ? state.tracks : NO_TRACKS;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => preparedTrackRows(tracks, lookup), [tracks, lookup, libraryIndex]);
  const play = useCallback((mode: PlayMode) => start(buildPreparedPlay(playlistId, rows, mode, Math.random)), [playlistId, rows]);
  const playFrom = useCallback((trackId: number) => start(buildPlayFromRow(playlistId, rows, trackId)), [playlistId, rows]);
  const playableCount = useMemo(() => rows.filter((r) => r.onDevice).length, [rows]);
  return { state: state.status, rows, playableCount, play, playFrom };
}
