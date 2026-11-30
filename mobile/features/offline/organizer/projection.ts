/**
 * Read model for the organizer (plan Decision 2): server session (live query
 * or prepared snapshot) + the outbox's undelivered bucket.assign/unassign
 * entries for that session, replayed in seq order. Conflict/failed entries
 * are not replayed, so a rejected command just drops out of the view; there
 * is no snapshot rollback.
 */
import type { BucketSession } from '@music-minion/shared';
import type { OutboxEntry, OutboxLog } from '../outbox/outboxTypes';

export const ASSIGN_KIND = 'bucket.assign';
export const UNASSIGN_KIND = 'bucket.unassign';
export type OrganizerCommandKind = typeof ASSIGN_KIND | typeof UNASSIGN_KIND;

export interface BucketTrackPayload {
  readonly sessionId: string;
  readonly bucketId: string;
  readonly trackId: number;
}

export interface OrganizerOp {
  readonly id: string;
  readonly seq: number;
  readonly kind: OrganizerCommandKind;
  readonly payload: BucketTrackPayload;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const isOrganizerKind = (kind: string): kind is OrganizerCommandKind => kind === ASSIGN_KIND || kind === UNASSIGN_KIND;

export const parsePayload = (raw: unknown): BucketTrackPayload | null => {
  if (!isRecord(raw) || typeof raw.sessionId !== 'string' || typeof raw.bucketId !== 'string') return null;
  if (!Number.isInteger(raw.trackId)) return null;
  return { sessionId: raw.sessionId, bucketId: raw.bucketId, trackId: Number(raw.trackId) };
};

/** An outbox entry as an organizer op, or null for any other kind / a bad payload. */
export const toOp = (entry: OutboxEntry): OrganizerOp | null => {
  if (!isOrganizerKind(entry.kind)) return null;
  const payload = parsePayload(entry.payload);
  return payload ? { id: entry.id, seq: entry.seq, kind: entry.kind, payload } : null;
};

const isUndelivered = (e: OutboxEntry): boolean => e.state === 'pending' || e.state === 'sent';

/** Organizer ops among `entries`, for one session or (null) all of them, in seq order. */
const opsFor = (entries: readonly OutboxEntry[], sessionId: string | null): OrganizerOp[] =>
  entries
    .map(toOp)
    .filter((op): op is OrganizerOp => op !== null && (sessionId === null || op.payload.sessionId === sessionId))
    .sort((a, b) => a.seq - b.seq);

/** Ops the projection replays: pending/sent entries for `sessionId` (null: all), in seq order. */
export const pendingOps = (log: OutboxLog, sessionId: string | null): OrganizerOp[] =>
  opsFor(log.entries.filter(isUndelivered), sessionId);

/** Ops for `sessionId` stuck in conflict/failed (the organizer's issue badge). */
export const conflictOps = (log: OutboxLog, sessionId: string): OrganizerOp[] =>
  opsFor(log.entries.filter((e) => e.state === 'conflict' || e.state === 'failed'), sessionId);

/**
 * Undelivered ops for `sessionId` in `prev` that left the log by `next`: the
 * drainer compacts applied entries away. (Sync issues can only discard
 * conflict/failed entries, which never count as undelivered.)
 */
export const settledOps = (prev: OutboxLog, next: OutboxLog, sessionId: string | null): OrganizerOp[] => {
  const still = new Set(next.entries.map((e) => e.id));
  return pendingOps(prev, sessionId).filter((op) => !still.has(op.id));
};

const universe = (session: BucketSession): Set<number> => {
  const ids = new Set<number>(session.unassigned_track_ids);
  session.buckets.forEach((b) => b.track_ids.forEach((id) => ids.add(id)));
  return ids;
};

const assignedIds = (session: BucketSession): Set<number> => {
  const ids = new Set<number>();
  session.buckets.forEach((b) => b.track_ids.forEach((id) => ids.add(id)));
  return ids;
};

const editBucket = (session: BucketSession, op: OrganizerOp): BucketSession['buckets'] =>
  session.buckets.map((b) => {
    if (b.id !== op.payload.bucketId) return b;
    const has = b.track_ids.includes(op.payload.trackId);
    if (op.kind === ASSIGN_KIND) return has ? b : { ...b, track_ids: [...b.track_ids, op.payload.trackId] };
    return has ? { ...b, track_ids: b.track_ids.filter((id) => id !== op.payload.trackId) } : b;
  });

/**
 * Unassigned = every session track in no bucket. Keeps the base order and
 * appends tracks that just became unassigned (in op order), like the server
 * does for its own optimistic updates.
 */
const withUnassigned = (session: BucketSession, buckets: BucketSession['buckets'], trackId: number): BucketSession => {
  const next = { ...session, buckets };
  const assigned = assignedIds(next);
  const kept = session.unassigned_track_ids.filter((id) => !assigned.has(id));
  const add = !assigned.has(trackId) && !kept.includes(trackId) ? [trackId] : [];
  return { ...next, unassigned_track_ids: [...kept, ...add] };
};

/** One op on a session. Unknown buckets and tracks outside the session are no-ops. */
export const applyOp = (session: BucketSession, op: OrganizerOp): BucketSession => {
  if (op.payload.sessionId !== session.id || !universe(session).has(op.payload.trackId)) return session;
  if (!session.buckets.some((b) => b.id === op.payload.bucketId)) return session;
  return withUnassigned(session, editBucket(session, op), op.payload.trackId);
};

export const applyOps = (session: BucketSession, ops: readonly OrganizerOp[]): BucketSession => ops.reduce(applyOp, session);

/** sessionId -> its ops, keeping seq order. */
export const groupBySession = (ops: readonly OrganizerOp[]): Map<string, OrganizerOp[]> => {
  const out = new Map<string, OrganizerOp[]>();
  ops.forEach((op) => out.set(op.payload.sessionId, [...(out.get(op.payload.sessionId) ?? []), op]));
  return out;
};

/** The session the organizer shows: base + undelivered ops. */
export const projectSession = (base: BucketSession, log: OutboxLog): BucketSession =>
  applyOps(base, pendingOps(log, base.id));
