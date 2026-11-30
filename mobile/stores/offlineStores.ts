/**
 * App instances of the offline data layer: connectivity store, the singleton
 * outbox drainer + service, and the prepared-snapshot store, wired to
 * AsyncStorage, expo-file-system and the shared API client.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDefaultApiClient, getPlaylistsByLibrary, getSession, listActiveSessions, lookupTracks } from '@music-minion/shared';
import { createConnectivityStore } from '../features/offline/connectivity/connectivityStore';
import { isApiReachable, reachableServerId } from '../features/offline/connectivity/connectivity';
import { createDrainer, type DrainTarget } from '../features/offline/outbox/drainer';
import { createFileOutboxStorage } from '../features/offline/outbox/fileStorage';
import { createOutboxService } from '../features/offline/outbox/outboxService';
import type { EnqueueOptions, OutboxEntry } from '../features/offline/outbox/outboxTypes';
import { createSend } from '../features/offline/outbox/send';
import { createOrganizerSnapshotStore } from '../features/offline/organizer/organizerSnapshotStore';
import type { TracksPage } from '../features/offline/snapshots/refresh';
import { createSnapshotStore } from '../features/offline/snapshots/snapshotStore';
import { deleteJsonFile, readJsonFile, writeJsonFile } from '../features/offline/storage/jsonFile';
import { readForServer } from '../features/offline/storage/serverScope';

export const useConnectivityStore = createConnectivityStore(AsyncStorage);

const currentServerId = (): string | null => reachableServerId(useConnectivityStore.getState());

/** Pins the validated identity and the client in use right now for one drain run. */
const currentDrainTarget = (): DrainTarget | null => {
  const serverId = currentServerId();
  return serverId === null ? null : { serverId, send: createSend(getDefaultApiClient(), serverId) };
};

export const outboxDrainer = createDrainer({
  storage: createFileOutboxStorage(),
  now: () => new Date(),
  getTarget: currentDrainTarget,
  getKnownServerId: () => useConnectivityStore.getState().knownServerId,
  newId: () => crypto.randomUUID(),
});

export const outboxService = createOutboxService({
  drainer: outboxDrainer,
  isReachable: () => isApiReachable(useConnectivityStore.getState()),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  now: () => Date.now(),
});

export const useOutboxStore = outboxService.store;

/**
 * Append a command (the UI's acknowledgement); drains right away when the
 * server is reachable.
 *
 * `opts.serverId`: identity of the server the command's data came from (the
 * prepared snapshot's serverId, or the server a play started on); defaults to
 * the connectivity store's knownServerId. `opts.id`: a stable command id; an
 * append with an id already in the outbox is a no-op returning that entry.
 */
export const enqueueCommand = (
  kind: string,
  payload: unknown,
  entityKeys: readonly string[],
  opts?: EnqueueOptions,
): Promise<OutboxEntry> => outboxService.enqueue(kind, payload, entityKeys, opts);

const knownServerId = (): string | null => useConnectivityStore.getState().knownServerId;

/** Snapshot writers check freshness against the outbox file itself and ack the journal. */
const journalDeps = {
  getOutboxLog: () => outboxDrainer.getLog(),
  ackApplied: (ids: readonly string[]) => outboxService.ackApplied(ids),
};

/**
 * A prepared snapshot file of the known server, or null: snapshots stamped
 * for another server are never read (their ids mean nothing here).
 */
export const readPreparedFile = (name: string): Promise<unknown> => readForServer(readJsonFile, knownServerId(), name);

const fetchTracksPage = (playlistId: number, offset: number, limit: number): Promise<TracksPage> =>
  getDefaultApiClient().request<TracksPage>(`/playlists/${playlistId}/tracks?limit=${limit}&offset=${offset}`);

export const useSnapshotStore = createSnapshotStore({
  listPlaylists: () => getPlaylistsByLibrary('local'),
  fetchTracksPage,
  fetchComparisonSnapshot: (id) => getDefaultApiClient().request<unknown>(`/comparisons/offline-snapshot?playlist_id=${id}`),
  readFile: readJsonFile,
  writeFile: writeJsonFile,
  deleteFile: deleteJsonFile,
  getServerId: currentServerId,
  getKnownServerId: knownServerId,
  now: () => Date.now(),
  ...journalDeps,
});

/** Prepared organizer sessions; read-only endpoints (never the create-or-resume POST). */
export const useOrganizerSnapshotStore = createOrganizerSnapshotStore({
  listActiveSessions,
  fetchSession: (id) => getSession(id),
  lookupTracks,
  readFile: readJsonFile,
  writeFile: writeJsonFile,
  deleteFile: deleteJsonFile,
  getServerId: currentServerId,
  getKnownServerId: knownServerId,
  now: () => Date.now(),
  ...journalDeps,
});
