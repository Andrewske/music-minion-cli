/**
 * Playlist organizer hook: one bucket session, offline-aware.
 *
 * Read model (offline plan Phase 4a): a server copy of the session (the live
 * create-or-resume query while reachable, else the fresher of its cached copy
 * and the prepared snapshot) + undelivered bucket.assign/unassign outbox
 * entries. A rejected command drops out of the projection; there is no
 * whole-session rollback. When entries settle, they are folded into the
 * cached session and the query is refetched so server truth takes over.
 *
 * Writes: assign/unassign go through the outbox (one path, online and
 * offline). Every other action needs the server; offline it rejects with
 * the gate's one-line reason (the screen also disables it).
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
import { ASSIGN_KIND, applyOps, conflictOps, pendingOps, projectSession, settledOps, type OrganizerCommandKind } from '../features/offline/organizer/projection';
import type { PreparedSession } from '../features/offline/organizer/sessionSnapshot';
import { writeMembership, type MembershipWriteDeps } from '../features/offline/organizer/writes';
import type { SnapshotTrack } from '../features/offline/snapshots/snapshots';
import { enqueueCommand, useConnectivityStore, useOrganizerSnapshotStore, useOutboxStore } from '../stores/offlineStores';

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
 * Settled entries (applied, compacted out of the outbox) fold into the cached
 * session at once, then the query refetches: no flicker between the drain and
 * the refetch.
 */
function useSettledSync(queryClient: QueryClient, queryKey: readonly unknown[], sessionId: string | undefined): void {
  useEffect(() => {
    if (!sessionId) return undefined;
    return useOutboxStore.subscribe((next, prev) => {
      const ops = settledOps(prev.log, next.log, sessionId);
      if (ops.length === 0) return;
      queryClient.setQueryData<BucketSession>(queryKey, (s) => (s && s.id === sessionId ? applyOps(s, ops) : s));
      void queryClient.invalidateQueries({ queryKey });
    });
  }, [queryClient, queryKey, sessionId]);
}

/** A fresh live copy of a prepared session refreshes its snapshot file. */
function useSaveLive(session: BucketSession | undefined, updatedAt: number): void {
  useEffect(() => {
    if (session && updatedAt > 0) void useOrganizerSnapshotStore.getState().saveLive(session);
  }, [session, updatedAt]);
}

const directWrite = (kind: OrganizerCommandKind, bucketId: string, trackId: number): Promise<unknown> =>
  kind === ASSIGN_KIND ? bucketsApi.assignTrack(bucketId, trackId) : bucketsApi.unassignTrack(bucketId, trackId);

function membershipDeps(queryClient: QueryClient, queryKey: readonly unknown[]): MembershipWriteDeps {
  return {
    enqueue: enqueueCommand,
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
  const { prepared, loading: preparedLoading } = usePreparedSession(sessionId);

  const live = useQuery({
    queryKey,
    queryFn: () => bucketsApi.createOrResumeSession(playlistId),
    enabled: enabled && !!playlistId && reachable,
    staleTime: 5 * 60 * 1000,
  });
  useSaveLive(live.data, live.dataUpdatedAt);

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
  const mutations = useServerMutations(queryClient, queryKey, session, blockedReason);
  const membership = useMembership(queryClient, queryKey, session);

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
    ...membership,
    ...mutations,
  };
}

type MembershipActions = Pick<UsePlaylistOrganizerReturn, 'assignTrack' | 'unassignTrack'>;

/** Assign/unassign: acknowledged once the outbox has the command on disk. */
function useMembership(queryClient: QueryClient, queryKey: readonly unknown[], session: BucketSession | undefined): MembershipActions {
  const write = useCallback(
    async (action: 'assign' | 'unassign', bucketId: string, trackId: number): Promise<void> => {
      const bucket = session?.buckets.find((b) => b.id === bucketId);
      if (!session || !bucket) throw new Error(`Organizer ${action}: bucket ${bucketId} is not in the loaded session`);
      await writeMembership(membershipDeps(queryClient, queryKey), action, session, bucket, trackId);
    },
    [queryClient, queryKey, session]
  );
  return {
    assignTrack: useCallback((bucketId: string, trackId: number) => write('assign', bucketId, trackId), [write]),
    unassignTrack: useCallback((bucketId: string, trackId: number) => write('unassign', bucketId, trackId), [write]),
  };
}

type ServerActions = Omit<
  UsePlaylistOrganizerReturn,
  'session' | 'isLoading' | 'error' | 'buckets' | 'unassignedTrackIds' | 'reachable' | 'source' | 'preparedTracks' |
  'asOf' | 'pendingCount' | 'conflictCount' | 'blockedReason' | 'assignTrack' | 'unassignTrack'
>;

/** Run `fn` only when `action` is allowed right now; otherwise reject with the reason. */
const gated = <A extends unknown[], R>(
  blockedReason: (action: OrganizerAction) => string | null,
  action: OrganizerAction,
  fn: (...args: A) => Promise<R>
): ((...args: A) => Promise<R>) => (...args: A): Promise<R> => {
  const reason = blockedReason(action);
  return reason === null ? fn(...args) : Promise.reject(new Error(reason));
};

type Gate = (action: OrganizerAction) => string | null;
type Invalidate = () => Promise<void>;

function useBucketMutations(invalidate: Invalidate, session: BucketSession | undefined, gate: Gate): Pick<ServerActions, 'createBucket' | 'updateBucket' | 'deleteBucket'> {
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
    deleteBucket: gated(gate, 'deleteBucket', (bucketId: string) => remove.mutateAsync(bucketId)),
  };
}

function useOrderMutations(invalidate: Invalidate, gate: Gate): Pick<ServerActions, 'moveBucket' | 'shuffleBucket' | 'reorderTracks'> {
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
    moveBucket: gated(gate, 'moveBucket', (bucketId: string, direction: 'up' | 'down') => move.mutateAsync({ bucketId, direction })),
    shuffleBucket: gated(gate, 'shuffleBucket', (bucketId: string) => shuffle.mutateAsync(bucketId)),
    reorderTracks: gated(gate, 'reorderTracks', (bucketId: string, trackIds: number[]) => reorder.mutateAsync({ bucketId, trackIds })),
  };
}

function useApplyMutation(queryClient: QueryClient, invalidate: Invalidate, session: BucketSession | undefined, gate: Gate): Pick<ServerActions, 'applyOrder' | 'isApplying'> {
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
  return { applyOrder: gated(gate, 'apply', () => apply.mutateAsync()), isApplying: apply.isPending };
}

/** Online-only organizer actions (plan: offline in 4b at the earliest). */
function useServerMutations(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  session: BucketSession | undefined,
  gate: Gate
): ServerActions {
  const invalidate = (): Promise<void> => queryClient.invalidateQueries({ queryKey });
  return {
    ...useBucketMutations(invalidate, session, gate),
    ...useOrderMutations(invalidate, gate),
    ...useApplyMutation(queryClient, invalidate, session, gate),
  };
}
