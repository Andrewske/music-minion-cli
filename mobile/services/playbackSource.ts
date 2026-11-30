/**
 * Playback URL resolution for RNTP: on-device file first, backend stream
 * otherwise (see features/local-library/resolver.ts), plus the record of what
 * is currently loaded so the error path knows a local file failed.
 */
import { resolvePlaybackSource } from '../features/local-library/resolver';
import type { PlaybackSource, ResolvableTrack } from '../features/local-library/resolver';
import { useLocalLibraryStore } from '../stores/localLibraryStore';
import { isBadStreamTarget, resolveStreamUrl } from './e2eHooks';

export type { PlaybackSource } from '../features/local-library/resolver';

interface LoadedSource extends PlaybackSource {
  trackId: number;
}

let loaded: LoadedSource | null = null;

/** Resolve and remember the source for a track about to be handed to RNTP. */
export function resolvePlaybackUri(track: ResolvableTrack): PlaybackSource {
  const source = resolvePlaybackSource(track, {
    lookupLocal: (relpath) => useLocalLibraryStore.getState().lookup(relpath),
    streamUrl: resolveStreamUrl,
    forceStream: isBadStreamTarget,
  });
  loaded = { ...source, trackId: track.id };
  return source;
}

/** Stream source for a track, bypassing the local index (local-file fallback). */
export function resolveStreamSource(trackId: number): PlaybackSource {
  const source: PlaybackSource = { kind: 'stream', url: resolveStreamUrl(trackId), relpath: null };
  loaded = { ...source, trackId };
  return source;
}

/** The local source loaded for this track, if the last load was an on-device file. */
export function loadedLocalSource(trackId: number | null): LoadedSource | null {
  if (trackId === null || !loaded || loaded.trackId !== trackId || loaded.kind !== 'local') return null;
  return loaded;
}

/** Forget an on-device file that failed to play so later loads stream it. */
export function dropFailedLocalFile(relpath: string): void {
  useLocalLibraryStore.getState().dropRelpath(relpath);
}
