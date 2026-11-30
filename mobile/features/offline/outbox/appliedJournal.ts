/**
 * Snapshot freshness against the outbox (fix for snapshots forgetting
 * successful writes). A fetched snapshot of one entity (`session:<id>`,
 * `playlist:<id>`) is only trusted when every command touching that entity
 * is provably in it or provably not in it:
 *
 * - applied record: the server applied it inside [firstSentAt, appliedAt].
 *   Fetch started after appliedAt -> included (ack it). Fetch ended before
 *   firstSentAt -> excluded (stays in the journal, projected on top).
 * - in-flight entry (sent/stale): sent before the fetch ended -> unknown.
 * - pending (never sent), conflict, failed: not applied -> excluded.
 *
 * Anything unknown rejects the fetch: the old snapshot + journal stay, and
 * the next refresh (after the outbox settles) tries again.
 */
import { appliedOf, settledMark } from './outbox';
import type { AppliedRecord, OutboxEntry, OutboxLog } from './outboxTypes';

export interface FetchWindow {
  /** ms, client clock, taken right before the first request. */
  readonly startedAt: number;
  /** ms, client clock, taken after the last response arrived. */
  readonly endedAt: number;
  /**
   * The outbox's applied mark (`Drainer.appliedMark`), read before the first
   * request went out. Every record at or below it was applied before the
   * fetch began. Optional only for callers that cannot capture it; without
   * it a fetch can never pass an entity's settled mark.
   */
  readonly appliedMark?: number;
}

/** in_flight: a write may still land; landed: a write applied during the fetch; settled: an acked write the fetch may predate. */
export type RejectCode = 'in_flight' | 'landed' | 'settled';

export type Freshness =
  | { readonly kind: 'accept'; readonly included: readonly AppliedRecord[]; readonly excluded: readonly AppliedRecord[] }
  | { readonly kind: 'reject'; readonly code: RejectCode; readonly reason: string };

const touches = (keys: readonly string[], entityKey: string): boolean => keys.includes(entityKey);

/** Unacked applied records for one entity on one server, oldest first. */
export const appliedFor = (log: OutboxLog, serverId: string, entityKey: string): AppliedRecord[] =>
  appliedOf(log).filter((r) => r.serverId === serverId && touches(r.entityKeys, entityKey)).sort((a, b) => a.seq - b.seq);

const inFlightBefore = (e: OutboxEntry, endedAt: number): boolean =>
  (e.state === 'sent' || e.state === 'stale') && Date.parse(e.firstSentAt ?? e.createdAt) <= endedAt;

const appliedBefore = (r: AppliedRecord, w: FetchWindow): boolean =>
  w.appliedMark !== undefined && r.appliedSeq !== undefined ? r.appliedSeq <= w.appliedMark : Date.parse(r.appliedAt) < w.startedAt;

const placement = (r: AppliedRecord, w: FetchWindow): 'included' | 'excluded' | 'unknown' => {
  if (appliedBefore(r, w)) return 'included';
  if (Date.parse(r.firstSentAt) > w.endedAt) return 'excluded';
  return 'unknown';
};

/** Is a snapshot of `entityKey` fetched during `w` consistent with what this phone sent? */
export const judgeFetch = (log: OutboxLog, serverId: string, entityKey: string, w: FetchWindow): Freshness => {
  const settled = settledMark(log, serverId, entityKey);
  if (settled > (w.appliedMark ?? 0)) {
    return { kind: 'reject', code: 'settled', reason: `${entityKey} was fetched before a change this phone already folded in` };
  }
  const flying = log.entries.filter((e) => e.serverId === serverId && touches(e.entityKeys, entityKey) && inFlightBefore(e, w.endedAt));
  if (flying.length > 0) return { kind: 'reject', code: 'in_flight', reason: `${flying.length} change(s) for ${entityKey} still in flight` };
  const records = appliedFor(log, serverId, entityKey);
  const unknown = records.filter((r) => placement(r, w) === 'unknown');
  if (unknown.length > 0) return { kind: 'reject', code: 'landed', reason: `${unknown.length} change(s) for ${entityKey} landed while it was fetched` };
  return {
    kind: 'accept',
    included: records.filter((r) => placement(r, w) === 'included'),
    excluded: records.filter((r) => placement(r, w) === 'excluded'),
  };
};

/** Records in `next` that were not in `prev` (new applied outcomes). */
export const newlyApplied = (prev: OutboxLog, next: OutboxLog): AppliedRecord[] => {
  const seen = new Set(appliedOf(prev).map((r) => r.id));
  return appliedOf(next).filter((r) => !seen.has(r.id));
};
