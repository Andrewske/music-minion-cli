/**
 * Playlist organizer hook: one bucket session, offline-aware.
 *
 * Read model (offline plan Phase 4a): a server copy of the session (the live
 * query while reachable, else the fresher of its cached copy and the
 * prepared snapshot) + undelivered bucket.assign/unassign outbox entries. A
 * rejected command drops out of the projection; there is no whole-session
 * rollback. When the server confirms entries (applied journal, never an
 * entry just disappearing), they fold into the cached session and the query
 * refetches with the read-only GET so server truth takes over.
 *
 * Writes: assign/unassign go through the outbox (one path, online and
 * offline), stamped with the shown copy's server. Every other action needs
 * the server; offline it rejects with the gate's one-line reason (the screen
 * also disables it). Actions that depend on membership first wait for this
 * session's outbox entries to settle (useSessionSettle).
 */
import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import * as bucketsApi from '@music-minion/shared';
import type { Bucket, BucketSession } from '@music-minion/shared';
import { organizerSessionKey } from './useOrganizerSessions';
import { isApiReachable } from '../features/offline/connectivity/connectivity';
import { chooseBase, type BaseSource } from '../features/offline/organizer/baseSession';
import { actionBlockedReason, type OrganizerAction } from '../features/offline/organizer/gating';
import { fetchLiveSession, type LiveSessionDeps, type LiveWindow } from '../features/offline/organizer/liveSession';
import { ASSIGN_KIND, appliedOps, applyOps, conflictOps, pendingOps, projectSession, type OrganizerCommandKind } from '../features/offline/organizer/projection';
import { newlyApplied } from '../features/offline/outbox/appliedJournal';
import { useSessionSettle } from './useSessionSettle';
import type { PreparedSession } from '../features/offline/organizer/sessionSnapshot';
import { writeMembership, type MembershipWriteDeps } from '../features/offline/organizer/writes';
import type { SnapshotTrack } from '../features/offline/snapshots/snapshots';
import {
  currentTarget, enqueueCommand, liveCallsFor, organizerGate, outboxDrainer, useConnectivityStore, useOrganizerSnapshotStore, useOutboxStore,
} from '../stores/offlineStores';

interface UsePlaylistOrganizerOptions {
  playlistId: number;
  /** The route's session; offline it picks the prepared snapshot. */
  sessionId: string;
  enabled?: boolean;
}

export interface UsePlaylistOrganizerReturn {
  session: BucketSession | undefined;
  isLoading: boolean;
  error: Error | null;
  buckets: Bucket[];
  unassignedTrackIds: number[];
  reachable: boolean;
  source: BaseSource | null;
  /** Prepared track metadata (labels + on-device checks); empty when not prepared. */
  preparedTracks: Readonly<Record<string, SnapshotTrack>>;
  /** When the shown server copy left the server (ms). */
  asOf: number | null;
  /** Undelivered assign/unassign commands for this session. */
  pendingCount: number;
  /** Commands for this session stuck in conflict/failed. */
  conflictCount: number;
  blockedReason: (action: OrganizerAction) => string | null;
  createBucket: (name: string, emojiId?: string) => Promise<Bucket>;
  updateBucket: (bucketId: string, updates: { name?: string; emoji_id?: string | null }) => Promise<Bucket>;
  deleteBucket: (bucketId: string) => Promise<void>;
  moveBucket: (bucketId: string, direction: 'up' | 'down') => Promise<void>;
  shuffleBucket: (bucketId: string) => Promise<number[]>;
  assignTrack: (bucketId: string, trackId: number) => Promise<void>;
  unassignTrack: (bucketId: string, trackId: number) => Promise<void>;
  reorderTracks: (bucketId: string, trackIds: number[]) => Promise<void>;
  applyOrder: () => Promise<void>;
  isApplying: boolean;
  /** A dependent action is waiting for this session's changes to reach the server. */
  syncing: boolean;
}

const NO_TRACKS: Readonly<Record<string, SnapshotTrack>> = {};

interface PreparedState {
  readonly prepared: PreparedSession | null;
  /** Prepared on disk but not read yet. */
  readonly loading: boolean;
}

/** Load the route session's prepared snapshot into the store (no-op when not prepared). */
function usePreparedSession(sessionId: string): PreparedState {
  const prepared = useOrganizerSnapshotStore((s) => s.loaded[sessionId] ?? null);
  const isPrepared = useOrganizerSnapshotStore((s) => s.index.meta[sessionId] !== undefined);
  const hydrated = useOrganizerSnapshotStore((s) => s.hydrated);
  useEffect(() => {
    if (isPrepared && !prepared) void useOrganizerSnapshotStore.getState().load(sessionId);
  }, [isPrepared, prepared, sessionId]);
  return { prepared, loading: !hydrated || (isPrepared && !prepared) };
}

/**
 * Entries the server confirmed (new applied-journal records) fold into the
 * cached session at once, then the query refetches (read-only GET): no
 * flicker between the drain and the refetch. Discarded entries never count.
 */
function useSettledSync(queryClient: QueryClient, queryKey: readonly unknown[], sessionId: string | undefined): void {
  useEffect(() => {
    if (!sessionId) return undefined;
    return useOutboxStore.subscribe((next, prev) => {
      const ops = appliedOps(newlyApplied(prev.log, next.log)).filter((op) => op.payload.sessionId === sessionId);
      if (ops.length === 0) return;
      queryClient.setQueryData<BucketSession>(queryKey, (s) => (s && s.id === sessionId ? applyOps(s, ops) : s));
      void queryClient.invalidateQueries({ queryKey });
    });
  }, [queryClient, queryKey, sessionId]);
}

/** Origin of each live copy, by object identity (the query disables structural sharing). */
interface LiveMeta {
  readonly serverId: string;
  readonly window: LiveWindow | null;
}
const liveMeta = new WeakMap<BucketSession, LiveMeta>();

const liveSessionDeps: LiveSessionDeps = {
  getTarget: currentTarget,
  callsFor: liveCallsFor,
  appliedMark: () => outboxDrainer.appliedMark(),
  getOutboxLog: () => outboxDrainer.getLog(),
  now: Date.now,
};

async function fetchOpen(queryClient: QueryClient, queryKey: readonly unknown[], routeSessionId: string, playlistId: number): Promise<BucketSession> {
  const openId = queryClient.getQueryData<BucketSession>(queryKey)?.id ?? routeSessionId;
  const { session, serverId, window } = await fetchLiveSession(liveSessionDeps, openId, playlistId);
  liveMeta.set(session, { serverId, window });
  return session;
}

/** A GET copy of a prepared session refreshes its snapshot file (if consistent with the outbox, from the same server). */
function useSaveLive(session: BucketSession | undefined): void {
  useEffect(() => {
    const window = session ? liveMeta.get(session)?.window : undefined;
    if (session && window) void useOrganizerSnapshotStore.getState().saveLive(session, window);
  }, [session]);
}

/**
 * The server a shown copy came from: the prepared file's, or the live copy's
 * fetch origin. A live copy loaded by a session switch (no fetch meta) falls
 * back to the server validated now.
 */
const copyServerId = (base: ReturnType<typeof chooseBase>, prepared: PreparedSession | null, liveServerId: string | null): string | null => {
  if (!base) return null;
  if (base.source === 'prepared') return prepared?.serverId ?? null;
  return liveMeta.get(base.session)?.serverId ?? liveServerId;
};

const directWrite = (kind: OrganizerCommandKind, bucketId: string, trackId: number): Promise<unknown> =>
  kind === ASSIGN_KIND ? bucketsApi.assignTrack(bucketId, trackId) : bucketsApi.unassignTrack(bucketId, trackId);

function membershipDeps(queryClient: QueryClient, queryKey: readonly unknown[], serverId: string | null): MembershipWriteDeps {
  return {
    enqueue: enqueueCommand,
    serverId,
    direct: async (kind, bucketId, trackId) => {
      await directWrite(kind, bucketId, trackId);
      await queryClient.invalidateQueries({ queryKey });
    },
    isReachable: () => isApiReachable(useConnectivityStore.getState()),
  };
}

export function usePlaylistOrganizer({ playlistId, sessionId, enabled = true }: UsePlaylistOrganizerOptions): UsePlaylistOrganizerReturn {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => organizerSessionKey(playlistId), [playlistId]);
  const reachable = useConnectivityStore(isApiReachable);
  const liveServerId = useConnectivityStore((s) => s.serverId);
  const { prepared, loading: preparedLoading } = usePreparedSession(sessionId);

  const live = useQuery({
    queryKey,
    queryFn: () => fetchOpen(queryClient, queryKey, sessionId, playlistId),
    enabled: enabled && !!playlistId && reachable,
    staleTime: 5 * 60 * 1000,
    structuralSharing: false,
  });
  useSaveLive(live.data);

  const base = useMemo(
    () => chooseBase({
      reachable,
      routeSessionId: sessionId,
      live: live.data ? { session: live.data, updatedAt: live.dataUpdatedAt } : null,
      prepared,
    }),
    [reachable, sessionId, live.data, live.dataUpdatedAt, prepared]
  );
  const log = useOutboxStore((s) => s.log);
  const session = useMemo(() => (base ? projectSession(base.session, log) : undefined), [base, log]);
  useSettledSync(queryClient, queryKey, session?.id);

  const conflictCount = session ? conflictOps(log, session.id).length : 0;
  const pendingCount = session ? pendingOps(log, session.id).length : 0;
  const blockedReason = useCallback(
    (action: OrganizerAction): string | null => actionBlockedReason(action, { reachable, session }),
    [reachable, session]
  );
  const { syncing, runSettled } = useSessionSettle();
  const settled = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => runSettled(session?.id, fn), [runSettled, session?.id]);
  const mutations = useServerMutations(queryClient, queryKey, session, { gate: blockedReason, settled });
  // Commands carry the identity of the copy they were made from.
  const serverId = copyServerId(base, prepared, liveServerId);
  const membership = useMembership(queryClient, queryKey, session, serverId);

  return {
    session,
    isLoading: !session && (reachable ? live.isLoading : preparedLoading),
    error: session ? null : (live.error ?? null),
    buckets: session?.buckets ?? [],
    unassignedTrackIds: session?.unassigned_track_ids ?? [],
    reachable,
    source: base?.source ?? null,
    preparedTracks: prepared?.tracks ?? NO_TRACKS,
    asOf: base?.asOf ?? null,
    pendingCount,
    conflictCount,
    blockedReason,
    syncing,
    ...membership,
    ...mutations,
  };
}

type MembershipActions = Pick<UsePlaylistOrganizerReturn, 'assignTrack' | 'unassignTrack'>;

/**
 * Assign/unassign: acknowledged once the outbox has the command on disk (or,
 * for a linked bucket, once the REST call returned). Admitted under the
 * session's gate, so Finish/Apply never sees a half-admitted write.
 */
function useMembership(queryClient: QueryClient, queryKey: readonly unknown[], session: BucketSession | undefined, serverId: string | null): MembershipActions {
  const write = useCallback(
    async (action: 'assign' | 'unassign', bucketId: string, trackId: number): Promise<void> => {
      const bucket = session?.buckets.find((b) => b.id === bucketId);
      if (!session || !bucket) throw new Error(`Organizer ${action}: bucket ${bucketId} is not in the loaded session`);
      await organizerGate.write(session.id, () => writeMembership(membershipDeps(queryClient, queryKey, serverId), action, session, bucket, trackId));
    },
    [queryClient, queryKey, session, serverId]
  );
  return {
    assignTrack: useCallback((bucketId: string, trackId: number) => write('assign', bucketId, trackId), [write]),
    unassignTrack: useCallback((bucketId: string, trackId: number) => write('unassign', bucketId, trackId), [write]),
  };
}

type ServerActions = Omit<
  UsePlaylistOrganizerReturn,
  'session' | 'isLoading' | 'error' | 'buckets' | 'unassignedTrackIds' | 'reachable' | 'source' | 'preparedTracks' |
  'asOf' | 'pendingCount' | 'conflictCount' | 'blockedReason' | 'assignTrack' | 'unassignTrack' | 'syncing'
>;

type Gate = (action: OrganizerAction) => string | null;
type Invalidate = () => Promise<void>;

interface Guards {
  readonly gate: Gate;
  /** Runs `fn` under this session's gate once its outbox entries landed; rejects with the reason it can't. */
  readonly settled: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** Run `fn` only when `action` is allowed right now; otherwise reject with the reason. */
const gated = <A extends unknown[], R>(
  gate: Gate,
  action: OrganizerAction,
  fn: (...args: A) => Promise<R>
): ((...args: A) => Promise<R>) => (...args: A): Promise<R> => {
  const reason = gate(action);
  return reason === null ? fn(...args) : Promise.reject(new Error(reason));
};

/** `gated`, and the server must have this session's assigns first, with no assign admitted meanwhile (membership-dependent actions). */
const gatedAfterSync = <A extends unknown[], R>(
  guards: Guards,
  action: OrganizerAction,
  fn: (...args: A) => Promise<R>
): ((...args: A) => Promise<R>) => gated(guards.gate, action, (...args: A): Promise<R> => guards.settled(() => fn(...args)));

function useBucketMutations(invalidate: Invalidate, session: BucketSession | undefined, guards: Guards): Pick<ServerActions, 'createBucket' | 'updateBucket' | 'deleteBucket'> {
  const { gate } = guards;
  const create = useMutation({
    mutationFn: (params: { name: string; emojiId?: string }) => {
      if (!session) throw new Error('No active session');
      return bucketsApi.createBucket(session.id, { name: params.name, emoji_id: params.emojiId });
    },
    onSuccess: invalidate,
  });
  const update = useMutation({
    mutationFn: (params: { bucketId: string; updates: { name?: string; emoji_id?: string | null } }) =>
      bucketsApi.updateBucket(params.bucketId, params.updates),
    onSuccess: invalidate,
  });
  const remove = useMutation({ mutationFn: bucketsApi.deleteBucket, onSuccess: invalidate });
  return {
    createBucket: gated(gate, 'createBucket', (name: string, emojiId?: string) => create.mutateAsync({ name, emojiId })),
    updateBucket: gated(gate, 'renameBucket', (bucketId: string, updates: { name?: string; emoji_id?: string | null }) =>
      update.mutateAsync({ bucketId, updates })),
    deleteBucket: gatedAfterSync(guards, 'deleteBucket', (bucketId: string) => remove.mutateAsync(bucketId)),
  };
}

function useOrderMutations(invalidate: Invalidate, guards: Guards): Pick<ServerActions, 'moveBucket' | 'shuffleBucket' | 'reorderTracks'> {
  const move = useMutation({
    mutationFn: (params: { bucketId: string; direction: 'up' | 'down' }) => bucketsApi.moveBucket(params.bucketId, params.direction),
    onSuccess: invalidate,
  });
  const shuffle = useMutation({ mutationFn: bucketsApi.shuffleBucket, onSuccess: invalidate });
  const reorder = useMutation({
    mutationFn: (params: { bucketId: string; trackIds: number[] }) => bucketsApi.reorderTracks(params.bucketId, params.trackIds),
    onSuccess: invalidate,
  });
  return {
    moveBucket: gatedAfterSync(guards, 'moveBucket', (bucketId: string, direction: 'up' | 'down') => move.mutateAsync({ bucketId, direction })),
    shuffleBucket: gatedAfterSync(guards, 'shuffleBucket', (bucketId: string) => shuffle.mutateAsync(bucketId)),
    reorderTracks: gatedAfterSync(guards, 'reorderTracks', (bucketId: string, trackIds: number[]) => reorder.mutateAsync({ bucketId, trackIds })),
  };
}

function useApplyMutation(queryClient: QueryClient, invalidate: Invalidate, session: BucketSession | undefined, guards: Guards): Pick<ServerActions, 'applyOrder' | 'isApplying'> {
  const apply = useMutation({
    mutationFn: () => {
      if (!session) throw new Error('No active session');
      return bucketsApi.applySession(session.id);
    },
    onSuccess: () => {
      void invalidate();
      void queryClient.invalidateQueries({ queryKey: ['playlists'] });
    },
  });
  return { applyOrder: gatedAfterSync(guards, 'apply', () => apply.mutateAsync()), isApplying: apply.isPending };
}

/** Online-only organizer actions (plan: offline in 4b at the earliest). */
function useServerMutations(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  session: BucketSession | undefined,
  guards: Guards
): ServerActions {
  const invalidate = (): Promise<void> => queryClient.invalidateQueries({ queryKey });
  return {
    ...useBucketMutations(invalidate, session, guards),
    ...useOrderMutations(invalidate, guards),
    ...useApplyMutation(queryClient, invalidate, session, guards),
  };
}
