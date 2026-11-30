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
  deliverPlays, handleLocalEvent, localNext, localPause, localPlay, localPrev, restoreLocal, seekLocal, toggleLocalShuffle,
} from '../features/local-player/localDriver';
import type { LocalDriverDeps } from '../features/local-player/localDriver';
import {
  maybeTakeOver, parsePlayResponse, playLocally, playOrganizer, playTracks, resumeOnServer, syncOrganizerQueue, watchConnectivity,
} from '../features/local-player/controller';
import type { ControllerDeps, OrganizerPlayInput, PlayRequestBody, PlayResult } from '../features/local-player/controller';
import { createOwnerRouter } from '../features/local-player/ownerRouter';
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
  monoNow: () => performance.now(),
  // Persisted, so a headless runtime has it once the connectivity store hydrated;
  // a play started before that is delivered later under the then-known id.
  serverId: () => useConnectivityStore.getState().knownServerId,
  newId: () => crypto.randomUUID(),
  rng: Math.random,
};

const jsonOrNull = (res: Response): Promise<unknown> => res.json().catch(() => null);

async function postPlay(body: PlayRequestBody): Promise<PlayResult> {
  try {
    const res = await fetch(`${getDefaultApiClient().getBaseUrl()}/player/play`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return parsePlayResponse(res.status, await jsonOrNull(res));
  } catch (e) {
    return { status: 'failed', message: `POST /player/play: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Pause what the server thinks this device plays; the server driver ignores it while local owns RNTP. */
async function cancelServerPlay(): Promise<void> {
  try {
    await usePlayerStore.getState().pause();
  } catch {
    // Best effort: the server keeps a phantom segment until the next action.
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
  cancelServerPlay,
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
 * to on-device files, not stream URLs), then restore the local queue and
 * start watching reachability. Undelivered plays go to the outbox in the
 * background: a failed append never blocks the restore. Memoized; never rejects.
 */
export function initLocalPlayer(): Promise<void> {
  initPromise ??= (async (): Promise<void> => {
    await useLocalLibraryStore.getState().hydrate().catch(() => undefined);
    await restoreLocal(localDeps).catch(() => useLocalPlayerStore.setState({ restored: true }));
    void deliverPlays(localDeps);
    watchConnectivity(controllerDeps);
    if (!isApiReachable()) void maybeTakeOver(controllerDeps);
  })();
  return initPromise;
}

/**
 * Native events and remote commands go through this: it waits for the
 * restore, so an early (cold/headless) delivery reaches the persisted owner.
 */
export const routeByOwner = createOwnerRouter(initLocalPlayer, localOwnsPlayback);
