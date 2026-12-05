/**
 * Which URL RNTP gets for a track: the on-device file when its library
 * relpath is indexed, else the backend stream. Pure; the wiring with the
 * store and the e2e seam lives in services/playbackSource.ts.
 */

export interface PlaybackSource {
  kind: 'local' | 'stream';
  url: string;
  /** Set for local sources so a failed file can be dropped from the index. */
  relpath: string | null;
}

export interface ResolverDeps {
  /** Indexed URI for a relpath, or null. */
  lookupLocal: (relpath: string | null | undefined) => string | null;
  streamUrl: (trackId: number) => string;
  /** True when the e2e bad-stream seam wants this track to go over HTTP. */
  forceStream?: (trackId: number) => boolean;
}

export interface ResolvableTrack {
  id: number;
  library_relpath?: string | null;
}

export function resolvePlaybackSource(track: ResolvableTrack, deps: ResolverDeps): PlaybackSource {
  const forced = deps.forceStream?.(track.id) ?? false;
  const localUri = forced ? null : deps.lookupLocal(track.library_relpath);
  if (localUri && track.library_relpath) {
    return { kind: 'local', url: localUri, relpath: track.library_relpath };
  }
  return { kind: 'stream', url: deps.streamUrl(track.id), relpath: null };
}
