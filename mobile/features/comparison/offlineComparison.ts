/**
 * Offline comparison session (plan Phase 4c, mobile): pairs come from the
 * prepared comparison snapshot plus this phone's unapplied `comparison.record`
 * commands, limited to tracks whose audio is on the device. Pure functions;
 * the screen hook wires them to the outbox and the local library.
 */
import type { ComparisonPair, ComparisonProgress, TrackInfo } from '@music-minion/shared';
import { pickNextPair, projectRatings } from '../offline/comparisons/comparisons';
import type { PendingComparison, RatingTable, Rng } from '../offline/comparisons/comparisons';
import { DEFAULT_RATING } from '../offline/comparisons/elo';
import { toComparisonSnapshot } from '../offline/snapshots/snapshots';
import type { WireComparisonSnapshot, WireComparisonTrack } from '../offline/snapshots/snapshots';
import { newlyApplied } from '../offline/outbox/appliedJournal';
import { appliedOf, coverageLost } from '../offline/outbox/outbox';
import type { AppliedRecord, OutboxEntry, OutboxEntryState, OutboxLog } from '../offline/outbox/outboxTypes';

export const RECORD_KIND = 'comparison.record';
export const UNDO_KIND = 'comparison.undo';

export interface RecordPayload {
  readonly playlistId: number;
  readonly trackAId: number;
  readonly trackBId: number;
  readonly winnerId: number;
  readonly comparedAtUtc: string;
}

export interface UndoPayload {
  readonly playlistId: number;
  readonly commandId: string;
}

/** A vote cast in this screen session (newest last), kept so Undo can restore its pair. */
export interface SessionVote {
  readonly commandId: string;
  readonly comparison: PendingComparison;
  readonly pair: ComparisonPair;
}

export type OfflinePairResult =
  | { readonly kind: 'pair'; readonly pair: ComparisonPair }
  | { readonly kind: 'not-enough-tracks'; readonly available: number; readonly total: number }
  | { readonly kind: 'complete'; readonly progress: ComparisonProgress };

export type UndoStep =
  | { readonly kind: 'discard'; readonly commandId: string }
  | { readonly kind: 'enqueue-undo'; readonly payload: UndoPayload };

export const playlistEntityKeys = (playlistId: number): readonly string[] => [`playlist:${playlistId}`];

export const recordPayload = (playlistId: number, pair: ComparisonPair, winnerId: number, now: Date): RecordPayload => ({
  playlistId,
  trackAId: pair.track_a.id,
  trackBId: pair.track_b.id,
  winnerId,
  comparedAtUtc: now.toISOString(),
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const isRecordPayload = (v: unknown): v is RecordPayload =>
  isRecord(v) && typeof v.playlistId === 'number' && typeof v.trackAId === 'number' &&
  typeof v.trackBId === 'number' && typeof v.winnerId === 'number';

export const isUndoPayload = (v: unknown): v is UndoPayload =>
  isRecord(v) && typeof v.playlistId === 'number' && typeof v.commandId === 'string';

const toComparison = (p: RecordPayload): PendingComparison => ({
  playlistId: p.playlistId, trackAId: p.trackAId, trackBId: p.trackBId, winnerId: p.winnerId,
});

type Command = Pick<OutboxEntry, 'id' | 'seq' | 'kind' | 'payload' | 'serverId'>;

/** Outbox entries + unacked applied records of one server (foreign entries are quarantined, never applied). */
const commandsOf = (log: OutboxLog, serverId: string): { entries: OutboxEntry[]; applied: AppliedRecord[] } => ({
  entries: log.entries.filter((e) => e.serverId === serverId),
  applied: appliedOf(log).filter((r) => r.serverId === serverId),
});

/** Record ids that an undo command (queued, in any state, or applied) points at. */
const undoneIds = (commands: readonly Command[]): ReadonlySet<string> =>
  new Set(commands.filter((e) => e.kind === UNDO_KIND && isUndoPayload(e.payload))
    .map((e) => (e.payload as UndoPayload).commandId));

const recordsFor = <C extends Command>(commands: readonly C[], playlistId: number): C[] =>
  commands
    .filter((e) => e.kind === RECORD_KIND && isRecordPayload(e.payload) && e.payload.playlistId === playlistId)
    .sort((a, b) => a.seq - b.seq);

/** States the server will (or may already) apply; conflict/failed never land. */
const WILL_APPLY: ReadonlySet<OutboxEntryState> = new Set(['pending', 'sent']);

/**
 * Comparisons the snapshot doesn't know about yet, in apply order: session
 * votes already acked out of the journal (this screen's snapshot predates
 * them), applied votes still in the journal (the stored snapshot predates
 * them), then the playlist's records still in the outbox. Undone records
 * drop out. Only `serverId`'s commands count.
 */
export const pendingForProjection = (log: OutboxLog, playlistId: number, session: readonly SessionVote[], serverId: string): PendingComparison[] => {
  const { entries, applied } = commandsOf(log, serverId);
  const undone = undoneIds([...entries, ...applied]);
  const queued = recordsFor(entries, playlistId).filter((e) => WILL_APPLY.has(e.state) && !undone.has(e.id));
  const journal = recordsFor(applied, playlistId).filter((r) => !undone.has(r.id));
  const known = new Set([...recordsFor(entries, playlistId), ...journal].map((e) => e.id));
  const acked = session.filter((v) => !known.has(v.commandId) && !undone.has(v.commandId)).map((v) => v.comparison);
  return [...acked, ...[...journal, ...queued].map((e) => toComparison(e.payload as RecordPayload))];
};

/** Undo: a record that never left the phone is discarded; anything else gets a `comparison.undo`. */
export const undoStep = (log: OutboxLog, vote: SessionVote): UndoStep => {
  const entry = log.entries.find((e) => e.id === vote.commandId);
  if (entry && entry.state !== 'sent' && entry.state !== 'done') return { kind: 'discard', commandId: vote.commandId };
  return { kind: 'enqueue-undo', payload: { playlistId: vote.comparison.playlistId, commandId: vote.commandId } };
};

/** Track ids of the snapshot whose relpath resolves to a file on this phone. */
export const onDeviceIds = (snapshot: WireComparisonSnapshot, lookup: (relpath: string | null) => string | null): ReadonlySet<number> =>
  new Set(snapshot.tracks.filter((t) => t.libraryRelpath !== null && lookup(t.libraryRelpath) !== null).map((t) => t.id));

export const toTrackInfo = (t: WireComparisonTrack, ratings: RatingTable): TrackInfo => {
  const row = ratings[t.id];
  return {
    id: t.id,
    title: t.title,
    ...(t.artist ? { artist: t.artist } : {}),
    rating: row?.rating ?? DEFAULT_RATING,
    comparison_count: row?.comparisonCount ?? 0,
    wins: row?.wins ?? 0,
    losses: row?.losses ?? 0,
    has_waveform: false,
  };
};

const pairKey = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);

/** Server-style progress over the on-device tracks: distinct compared pairs / n(n-1)/2. */
export const offlineProgress = (snapshot: WireComparisonSnapshot, pending: readonly PendingComparison[], ids: ReadonlySet<number>): ComparisonProgress => {
  const n = ids.size;
  const total = (n * (n - 1)) / 2;
  const pairs = [...snapshot.comparedPairs, ...pending.map((c) => [c.trackAId, c.trackBId] as const)];
  const keys = new Set(pairs.filter(([a, b]) => a !== b && ids.has(a) && ids.has(b)).map(([a, b]) => pairKey(a, b)));
  const percentage = total === 0 ? 0 : Math.round((keys.size / total) * 1000) / 10;
  return { compared: keys.size, total, percentage };
};

export interface OfflinePairInput {
  readonly snapshot: WireComparisonSnapshot;
  readonly pending: readonly PendingComparison[];
  readonly onDevice: ReadonlySet<number>;
  readonly rng: Rng;
}

/** The next pair to compare offline, with projected ratings on both cards. */
export const nextOfflinePair = ({ snapshot, pending, onDevice, rng }: OfflinePairInput): OfflinePairResult => {
  const picker = toComparisonSnapshot(snapshot);
  const pick = pickNextPair(picker, pending, rng, { isOnDevice: (id) => onDevice.has(id) });
  if (pick.kind === 'not-enough-tracks') return { kind: 'not-enough-tracks', available: pick.available, total: picker.trackIds.length };
  if (pick.kind === 'complete') return { kind: 'complete', progress: offlineProgress(snapshot, pending, onDevice) };
  const ratings = projectRatings(picker, pending);
  const byId = new Map(snapshot.tracks.map((t) => [t.id, t] as const));
  const info = (id: number): TrackInfo | null => {
    const t = byId.get(id);
    return t ? toTrackInfo(t, ratings) : null;
  };
  const a = info(pick.trackAId);
  const b = info(pick.trackBId);
  return a && b ? { kind: 'pair', pair: { track_a: a, track_b: b } } : { kind: 'not-enough-tracks', available: onDevice.size, total: picker.trackIds.length };
};

export const relpathOf = (snapshot: WireComparisonSnapshot, trackId: number): string | null =>
  snapshot.tracks.find((t) => t.id === trackId)?.libraryRelpath ?? null;

/** Playlists whose comparison commands the server just confirmed (new applied-journal records). */
export const settledComparisonPlaylists = (prev: OutboxLog, next: OutboxLog): number[] => {
  const settled = newlyApplied(prev, next).filter((r) => r.kind === RECORD_KIND || r.kind === UNDO_KIND);
  const ids = settled.map((r) => (isRecord(r.payload) && typeof r.payload.playlistId === 'number' ? r.payload.playlistId : null));
  return [...new Set(ids.filter((id): id is number => id !== null))];
};

/**
 * Offline comparison needs every applied vote either in the snapshot or in
 * the journal. When the journal cap dropped unacked votes of this playlist,
 * the pair picker and ratings would silently forget them: refuse until a
 * fresh snapshot is read (which clears the mark).
 */
export const coverageBlockReason = (log: OutboxLog, serverId: string, playlistId: number): string | null =>
  coverageLost(log, serverId, playlistEntityKeys(playlistId)[0])
    ? 'Some synced votes for this playlist are no longer tracked on the phone. Refresh it while online before comparing offline.'
    : null;
