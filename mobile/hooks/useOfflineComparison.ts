/**
 * Offline comparison session: the prepared snapshot + outbox projection
 * (features/comparison/offlineComparison.ts) wired to the outbox, the local
 * library index and the comparison snapshot file. Votes are acknowledged
 * after the outbox append (plan Decision 2), never after a network call.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Track, TrackInfo } from '@music-minion/shared';
import Toast from 'react-native-toast-message';
import {
  RECORD_KIND,
  UNDO_KIND,
  coverageBlockReason,
  nextOfflinePair,
  onDeviceIds,
  pendingForProjection,
  playlistEntityKeys,
  recordPayload,
  relpathOf,
  undoStep,
} from '../features/comparison/offlineComparison';
import type { OfflinePairResult, SessionVote } from '../features/comparison/offlineComparison';
import { parseStoredComparison } from '../features/offline/snapshots/refresh';
import { comparisonFile } from '../features/offline/snapshots/snapshots';
import type { WireComparisonSnapshot } from '../features/offline/snapshots/snapshots';
import { enqueueCommand, outboxDrainer, outboxService, readPreparedFile, useOutboxStore } from '../stores/offlineStores';
import { useLocalLibraryStore } from '../stores/localLibraryStore';

export type OfflineSessionState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'ready';
      readonly snapshot: WireComparisonSnapshot;
      /** Server the snapshot came from: votes are stamped with it, never another one. */
      readonly serverId: string;
      readonly onDevice: ReadonlySet<number>;
      readonly votes: readonly SessionVote[];
      readonly result: OfflinePairResult;
    };

type Ready = Extract<OfflineSessionState, { status: 'ready' }>;

export interface OfflineComparisonSession {
  readonly state: OfflineSessionState;
  readonly busy: boolean;
  readonly vote: (winnerId: number) => Promise<void>;
  readonly undo: () => Promise<void>;
  /** Card -> playable local track (library_relpath from the snapshot). */
  readonly toTrack: (t: TrackInfo) => Track;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const pickFor = (playlistId: number, s: Omit<Ready, 'status' | 'result'>): Ready => ({
  status: 'ready',
  ...s,
  result: nextOfflinePair({
    snapshot: s.snapshot,
    pending: pendingForProjection(useOutboxStore.getState().log, playlistId, s.votes, s.serverId),
    onDevice: s.onDevice,
    rng: Math.random,
  }),
});

async function loadSession(playlistId: number): Promise<OfflineSessionState> {
  try {
    // readPreparedFile returns only files stamped for the known server.
    const { snapshot, serverId } = parseStoredComparison(await readPreparedFile(comparisonFile(playlistId)), playlistId);
    const blocked = coverageBlockReason(await outboxDrainer.getLog(), serverId, playlistId);
    if (blocked !== null) return { status: 'error', message: blocked };
    await useLocalLibraryStore.getState().hydrate().catch(() => undefined);
    const onDevice = onDeviceIds(snapshot, useLocalLibraryStore.getState().lookup);
    return pickFor(playlistId, { snapshot, serverId, onDevice, votes: [] });
  } catch (err) {
    return { status: 'error', message: `No prepared comparison data for this playlist (${errorText(err)}). Prepare it while online.` };
  }
}

async function castVote(playlistId: number, s: Ready, winnerId: number): Promise<Ready> {
  if (s.result.kind !== 'pair') return s;
  const pair = s.result.pair;
  const payload = recordPayload(playlistId, pair, winnerId, new Date());
  const entry = await enqueueCommand(RECORD_KIND, payload, playlistEntityKeys(playlistId), { serverId: s.serverId });
  const comparison = { playlistId, trackAId: payload.trackAId, trackBId: payload.trackBId, winnerId };
  return pickFor(playlistId, { ...s, votes: [...s.votes, { commandId: entry.id, comparison, pair }] });
}

/** Pending record -> drop it from the outbox; sent/applied (or a lost discard race) -> comparison.undo. */
async function undoLast(playlistId: number, s: Ready): Promise<Ready> {
  const last = s.votes.at(-1);
  if (!last) return s;
  const step = undoStep(useOutboxStore.getState().log, last);
  const discarded = step.kind === 'discard' && (await outboxService.discard(step.commandId));
  if (!discarded) await enqueueCommand(UNDO_KIND, { playlistId, commandId: last.commandId }, playlistEntityKeys(playlistId), { serverId: s.serverId });
  return { ...s, votes: s.votes.slice(0, -1), result: { kind: 'pair', pair: last.pair } };
}

function useSessionAction(
  playlistId: number,
  state: OfflineSessionState,
  setState: (s: OfflineSessionState) => void,
): { busy: boolean; run: (label: string, fn: (id: number, s: Ready) => Promise<Ready>) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const run = useCallback(async (label: string, fn: (id: number, s: Ready) => Promise<Ready>): Promise<void> => {
    if (lock.current || state.status !== 'ready') return;
    lock.current = true;
    setBusy(true);
    try {
      setState(await fn(playlistId, state));
    } catch (err) {
      Toast.show({ type: 'error', text1: `${label} not saved`, text2: errorText(err) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, [playlistId, state, setState]);
  return { busy, run };
}

export function useOfflineComparison(playlistId: number): OfflineComparisonSession {
  const [state, setState] = useState<OfflineSessionState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    void loadSession(playlistId).then((s) => { if (live) setState(s); });
    return () => { live = false; };
  }, [playlistId]);

  const { busy, run } = useSessionAction(playlistId, state, setState);
  const vote = useCallback((winnerId: number) => run('Vote', (id, s) => castVote(id, s, winnerId)), [run]);
  const undo = useCallback(() => run('Undo', undoLast), [run]);
  const snapshot = state.status === 'ready' ? state.snapshot : null;
  const toTrack = useCallback((t: TrackInfo): Track => ({
    id: t.id, title: t.title, artist: t.artist, library_relpath: snapshot ? relpathOf(snapshot, t.id) : null,
  }), [snapshot]);
  return { state, busy, vote, undo, toTrack };
}
