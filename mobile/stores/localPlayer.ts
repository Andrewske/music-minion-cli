/**
 * App instance of the local player: store, driver deps and controller,
 * wired to RNTP, expo-file-system and the seam adapters.
 *
 * Seams are wired to the offline data layer: connectivity store, prepared
 * playlist snapshots and the file-backed outbox (dataLayerAdapters.ts).
 */
import TrackPlayer from '@rntp/player';
import { getDefaultApiClient } from '@music-minion/shared';
import type { PlayContext, Track } from '@music-minion/shared';
import { createLocalPlayerStore } from '../features/local-player/localPlayerStore';
import {
  handleLocalEvent, localNext, localPause, localPlay, localPrev, restoreLocal, seekLocal, toggleLocalShuffle,
} from '../features/local-player/localDriver';
import type { LocalDriverDeps } from '../features/local-player/localDriver';
import {
  maybeTakeOver, playLocally, playOrganizer, playTracks, resumeOnServer, syncOrganizerQueue, watchConnectivity,
} from '../features/local-player/controller';
import type { ControllerDeps, OrganizerPlayInput, PlayRequestBody } from '../features/local-player/controller';
import type { TransportActions } from '../features/local-player/facade';
import { connectivityPort, outboxEnqueue, preparedPlaylistsPort } from '../features/local-player/dataLayerAdapters';
import { readJsonFile } from '../features/offline/storage/jsonFile';
import { enqueueCommand, useConnectivityStore } from './offlineStores';
import { expoFileStore } from '../features/local-player/fileStore';
import { dropFailedLocalFile, resolvePlaybackUri, resolveStreamSource } from '../services/playbackSource';
import type { PlaybackSource } from '../services/playbackSource';
import { usePlayerStore } from './playerStore';
import { useLocalLibraryStore } from './localLibraryStore';

// ── seams: offline data layer ────────────────────────────────────────────
export const connectivity = connectivityPort(useConnectivityStore);
const prepared = preparedPlaylistsPort(readJsonFile);

export const useLocalPlayerStore = createLocalPlayerStore();

const isApiReachable = (): boolean => connectivity.isApiReachable();

/**
 * Never throws: a headless start (lockscreen press, no UI) has no API client,
 * so a track without a local file gets an unplayable URL and is skipped.
 */
function resolveSafely(track: Track): PlaybackSource {
  try {
    return resolvePlaybackUri(track);
  } catch {
    return { kind: 'stream', url: `about:blank#${track.id}`, relpath: null };
  }
}

export const localDeps: LocalDriverDeps = {
  store: useLocalPlayerStore,
  rntp: TrackPlayer,
  resolve: resolveSafely,
  streamSource: resolveStreamSource,
  dropLocalFile: dropFailedLocalFile,
  isApiReachable,
  enqueueCommand: outboxEnqueue(enqueueCommand),
  files: expoFileStore,
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  rng: Math.random,
};

async function postPlay(body: PlayRequestBody): Promise<boolean> {
  try {
    const res = await fetch(`${getDefaultApiClient().getBaseUrl()}/player/play`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let serverLoadedOverride: number | null = null;

/** The engine picks this up as its "already loaded" track on the next owner switch. */
export function takeServerLoadedOverride(): number | null {
  const id = serverLoadedOverride;
  serverLoadedOverride = null;
  return id;
}

export const controllerDeps: ControllerDeps = {
  driver: localDeps,
  server: usePlayerStore,
  connectivity,
  prepared,
  activeMediaId: () => TrackPlayer.getActiveMediaItem()?.mediaId ?? null,
  postPlay,
  markServerLoaded: (trackId) => { serverLoadedOverride = trackId; },
};

export const localOwnsPlayback = (): boolean => useLocalPlayerStore.getState().ownership.owner === 'local';

export const localTransport: TransportActions = {
  play: () => localPlay(localDeps),
  pause: () => localPause(localDeps),
  next: () => void localNext(localDeps),
  prev: () => void localPrev(localDeps),
  seekMs: (ms) => seekLocal(localDeps, ms),
  toggleShuffle: () => toggleLocalShuffle(localDeps),
};

export const handleLocalPlaybackEvent = (event: Parameters<typeof handleLocalEvent>[1]): Promise<void> =>
  handleLocalEvent(localDeps, event);

export const playFromContext = (track: Track, context: PlayContext, visible: readonly Track[]): Promise<void> =>
  playTracks(controllerDeps, track, context, visible);

/** Local player only (on-device files), even when the server is reachable. */
export const playTracksLocally = (track: Track, context: PlayContext, tracks: readonly Track[]): Promise<void> =>
  playLocally(controllerDeps, track, context, tracks);

export const playOrganizerPool = (input: OrganizerPlayInput): Promise<boolean> => playOrganizer(controllerDeps, input);

export const followOrganizerPool = (sessionId: string, pool: readonly Track[]): boolean =>
  syncOrganizerQueue(controllerDeps, sessionId, pool);

export const resumePlaybackOnServer = (): Promise<boolean> => resumeOnServer(controllerDeps);

let initPromise: Promise<void> | null = null;

/**
 * Cold start: load the local file index first (restored items must resolve
 * to on-device files, not stream URLs) and the connectivity prefs (the
 * outbox needs the known server_id to record the crashed play; this runs
 * from the playback service, before or without the UI's offline runtime),
 * then restore the local queue and start watching reachability. Memoized.
 */
export function initLocalPlayer(): Promise<void> {
  initPromise ??= (async (): Promise<void> => {
    await Promise.all([
      useLocalLibraryStore.getState().hydrate().catch(() => undefined),
      useConnectivityStore.getState().hydrate().catch(() => undefined),
    ]);
    await restoreLocal(localDeps).catch(() => useLocalPlayerStore.setState({ restored: true }));
    watchConnectivity(controllerDeps);
    if (!isApiReachable()) void maybeTakeOver(controllerDeps);
  })();
  return initPromise;
}
