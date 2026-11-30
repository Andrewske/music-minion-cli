/**
 * App instances of the offline data layer: connectivity store, the singleton
 * outbox drainer + service, and the prepared-snapshot store, wired to
 * AsyncStorage, expo-file-system and the shared API client.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDefaultApiClient, getPlaylistsByLibrary, getSession, listActiveSessions, lookupTracks } from '@music-minion/shared';
import { createConnectivityStore } from '../features/offline/connectivity/connectivityStore';
import { isApiReachable, reachableServerId } from '../features/offline/connectivity/connectivity';
import { createDrainer } from '../features/offline/outbox/drainer';
import { createFileOutboxStorage } from '../features/offline/outbox/fileStorage';
import { createOutboxService } from '../features/offline/outbox/outboxService';
import type { OutboxEntry } from '../features/offline/outbox/outboxTypes';
import { createSend } from '../features/offline/outbox/send';
import { createOrganizerSnapshotStore } from '../features/offline/organizer/organizerSnapshotStore';
import type { TracksPage } from '../features/offline/snapshots/refresh';
import { createSnapshotStore } from '../features/offline/snapshots/snapshotStore';
import { deleteJsonFile, readJsonFile, writeJsonFile } from '../features/offline/storage/jsonFile';

export const useConnectivityStore = createConnectivityStore(AsyncStorage);

const currentServerId = (): string | null => reachableServerId(useConnectivityStore.getState());

export const outboxDrainer = createDrainer({
  storage: createFileOutboxStorage(),
  send: createSend(getDefaultApiClient),
  now: () => new Date(),
  getServerId: currentServerId,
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

/** Append a command (the UI's acknowledgement); drains right away when the server is reachable. */
export const enqueueCommand = (kind: string, payload: unknown, entityKeys: readonly string[]): Promise<OutboxEntry> =>
  outboxService.enqueue(kind, payload, entityKeys);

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
  now: () => Date.now(),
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
  now: () => Date.now(),
});
