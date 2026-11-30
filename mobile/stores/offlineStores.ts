/**
 * App instances of the offline data layer: connectivity store, the singleton
 * outbox drainer + service, and the prepared-snapshot store, wired to
 * AsyncStorage, expo-file-system and the shared API client.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createApiClient, type ApiClient } from '@music-minion/shared';
import { createConnectivityStore } from '../features/offline/connectivity/connectivityStore';
import { isApiReachable } from '../features/offline/connectivity/connectivity';
import { liveSessionCalls, sessionReads, snapshotReads, type LiveSessionCalls } from '../features/offline/connectivity/pinnedReads';
import { reachableTarget, type ServerTarget } from '../features/offline/connectivity/serverTarget';
import { createDrainer, type DrainTarget } from '../features/offline/outbox/drainer';
import { createFileOutboxStorage } from '../features/offline/outbox/fileStorage';
import { createOutboxService } from '../features/offline/outbox/outboxService';
import type { EnqueueOptions, OutboxEntry } from '../features/offline/outbox/outboxTypes';
import { createSend } from '../features/offline/outbox/send';
import { createOrganizerSnapshotStore } from '../features/offline/organizer/organizerSnapshotStore';
import { createSessionGate } from '../features/offline/organizer/settle';
import { createSnapshotStore } from '../features/offline/snapshots/snapshotStore';
import { deleteJsonFile, readJsonFile, writeJsonFile } from '../features/offline/storage/jsonFile';
import { readForServer } from '../features/offline/storage/serverScope';

export const useConnectivityStore = createConnectivityStore(AsyncStorage);

/** The validated server (identity + the URL that validated it) while reachable. */
export const currentTarget = (): ServerTarget | null => reachableTarget(useConnectivityStore.getState());

/** A client for one target's URL: never the mutable default client, which may already point elsewhere. */
export const clientFor = (target: ServerTarget): ApiClient => createApiClient(target.baseUrl);

/** Organizer live-session calls pinned to one target. */
export const liveCallsFor = (target: ServerTarget): LiveSessionCalls => liveSessionCalls(clientFor(target));

/** Pins the validated identity and a client for its URL for one drain run. */
const currentDrainTarget = (): DrainTarget | null => {
  const target = currentTarget();
  return target === null ? null : { serverId: target.serverId, send: createSend(clientFor(target), target.serverId) };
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

/** Snapshot writers check freshness against the outbox file itself, ack the journal, and clear coverage marks. */
const journalDeps = {
  getOutboxLog: () => outboxDrainer.getLog(),
  ackApplied: (ids: readonly string[]) => outboxService.ackApplied(ids),
  appliedMark: () => outboxDrainer.appliedMark(),
  clearCoverage: (serverId: string, entityKey: string, readMark: number) => outboxService.clearCoverage(serverId, entityKey, readMark),
};

/**
 * A prepared snapshot file of the known server, or null: snapshots stamped
 * for another server are never read (their ids mean nothing here).
 */
export const readPreparedFile = (name: string): Promise<unknown> => readForServer(readJsonFile, knownServerId(), name);

export const useSnapshotStore = createSnapshotStore({
  getTarget: currentTarget,
  readsFor: (target) => snapshotReads(clientFor(target)),
  readFile: readJsonFile,
  writeFile: writeJsonFile,
  deleteFile: deleteJsonFile,
  getKnownServerId: knownServerId,
  now: () => Date.now(),
  ...journalDeps,
});

/** Prepared organizer sessions; read-only endpoints (never the create-or-resume POST). */
export const useOrganizerSnapshotStore = createOrganizerSnapshotStore({
  getTarget: currentTarget,
  readsFor: (target) => sessionReads(clientFor(target)),
  readFile: readJsonFile,
  writeFile: writeJsonFile,
  deleteFile: deleteJsonFile,
  getKnownServerId: knownServerId,
  now: () => Date.now(),
  ...journalDeps,
});

/**
 * One gate per app for organizer sessions: membership writes and the actions
 * that depend on membership (apply, finish, delete, reorder, switch) take the
 * same per-session lock, and those actions settle against the outbox file.
 */
export const organizerGate = createSessionGate(() => ({
  readLog: () => outboxDrainer.getLog(),
  subscribe: (listener) => useOutboxStore.subscribe(() => listener()),
  kick: () => { void outboxService.drain(true); },
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  serverId: knownServerId(),
}));
