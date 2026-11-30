import {
  DEFAULT_SCHEMA_VERSION,
  STALE_SENT_AFTER_MS,
  APPLIED_JOURNAL_CAP,
  JOURNALED_KINDS,
  SETTLED_MARKS_CAP,
  type AppendContext,
  type AppliedRecord,
  type CommandResult,
  type CoverageLoss,
  type SettledMark,
  type CommandResultStatus,
  type OutboxCommand,
  type OutboxCommandInput,
  type OutboxEntry,
  type OutboxEntryState,
  type OutboxLog,
} from './outboxTypes';

/** Pure reducers over the outbox log. Every function returns a new log. */

/** Appends a pending entry. An id already in the log is a no-op (idempotent append). */
export const appendEntry = (
  log: OutboxLog,
  input: OutboxCommandInput,
  ctx: AppendContext,
): OutboxLog => {
  if (log.entries.some((e) => e.id === ctx.id)) return log;
  const entry: OutboxEntry = {
    id: ctx.id,
    seq: log.nextSeq,
    kind: input.kind,
    payload: input.payload,
    ...(input.baseRevision === undefined ? {} : { baseRevision: input.baseRevision }),
    createdAt: ctx.now.toISOString(),
    serverId: ctx.serverId,
    schemaVersion: input.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
    attempts: 0,
    state: 'pending',
    entityKeys: [...input.entityKeys],
  };
  return { ...log, nextSeq: log.nextSeq + 1, entries: [...log.entries, entry] };
};

const bySeq = (a: OutboxEntry, b: OutboxEntry): number => a.seq - b.seq;

const isBlocking = (state: OutboxEntryState): boolean =>
  state === 'conflict' || state === 'failed' || state === 'stale';

const isDeliverable = (state: OutboxEntryState): boolean =>
  state === 'pending' || state === 'sent';

const sharesKey = (keys: readonly string[], blocked: ReadonlySet<string>): boolean =>
  keys.some((key) => blocked.has(key));

/**
 * Ids of deliverable entries that must wait: an earlier entry touching one of
 * their entities is conflict/failed, or is itself blocked (transitive, in seq
 * order). Only entries for `serverId` count; foreign entries are quarantined.
 */
export const blockedIds = (log: OutboxLog, serverId: string): ReadonlySet<string> => {
  const blockedKeys = new Set<string>();
  const blocked = new Set<string>();
  const ordered = log.entries.filter((e) => e.serverId === serverId).sort(bySeq);
  for (const entry of ordered) {
    const mustWait = isDeliverable(entry.state) && sharesKey(entry.entityKeys, blockedKeys);
    if (mustWait) blocked.add(entry.id);
    if (mustWait || isBlocking(entry.state)) entry.entityKeys.forEach((k) => blockedKeys.add(k));
  }
  return blocked;
};

/**
 * Next commands to send, strictly in seq order. `sent` entries are included:
 * their earlier result was lost, and the server receipt makes a resend safe.
 * Several entries on the same entity may share a batch: each command carries
 * its entityKeys, and the server answers `blocked` for any command after a
 * failure on one of its entities, so dependents never apply past a conflict.
 */
export const nextBatch = (log: OutboxLog, serverId: string, limit: number): OutboxEntry[] => {
  const blocked = blockedIds(log, serverId);
  const ready = log.entries
    .filter((e) => e.serverId === serverId && isDeliverable(e.state) && !blocked.has(e.id))
    .sort(bySeq);
  return ready.slice(0, limit);
};

/** Entries written against another server. Never replayed; shown in Sync issues. */
export const quarantined = (log: OutboxLog, serverId: string): OutboxEntry[] =>
  log.entries.filter((e) => e.serverId !== serverId && e.state !== 'done').sort(bySeq);

const mapEntries = (
  log: OutboxLog,
  ids: ReadonlySet<string>,
  update: (entry: OutboxEntry) => OutboxEntry,
): OutboxLog => ({
  ...log,
  entries: log.entries.map((e) => (ids.has(e.id) ? update(e) : e)),
});

/** Claimed for a send: `sent`, one more attempt; `at` stamps `firstSentAt` once. */
export const markSent = (log: OutboxLog, ids: readonly string[], at?: Date): OutboxLog =>
  mapEntries(log, new Set(ids), (e) => ({
    ...e,
    state: 'sent',
    attempts: e.attempts + 1,
    ...(at && !e.firstSentAt ? { firstSentAt: at.toISOString() } : {}),
  }));

/**
 * Undo a claim the server provably never acted on (it refused the whole batch
 * before any write, e.g. a server mismatch): each entry gets its pre-claim
 * state back, plus `error`.
 */
export const restoreClaimed = (log: OutboxLog, claimed: readonly OutboxEntry[], error: string): OutboxLog => {
  const before = new Map(claimed.map((e) => [e.id, e] as const));
  return mapEntries(log, new Set(before.keys()), (e) => ({ ...(before.get(e.id) ?? e), lastError: error }));
};

const firstSentMs = (e: OutboxEntry): number => Date.parse(e.firstSentAt ?? e.createdAt);

/** `sent` entries first sent longer ago than the receipt horizon become `stale`. */
export const markStale = (log: OutboxLog, now: Date, horizonMs: number = STALE_SENT_AFTER_MS): OutboxLog => {
  const cutoff = now.getTime() - horizonMs;
  const ids = log.entries.filter((e) => e.state === 'sent' && firstSentMs(e) < cutoff).map((e) => e.id);
  if (ids.length === 0) return log;
  const error = 'unconfirmed for too long: the server may have forgotten it, so resending could apply it twice';
  return mapEntries(log, new Set(ids), (e) => ({ ...e, state: 'stale', lastError: error }));
};
const STATE_FOR_STATUS: Record<CommandResultStatus, OutboxEntryState> = {
  applied: 'done',
  duplicate: 'done',
  conflict: 'conflict',
  invalid: 'failed',
  mismatch: 'failed',
  unsupported: 'pending',
  blocked: 'pending',
};

const DEFAULT_ERROR: Record<CommandResultStatus, string | undefined> = {
  applied: undefined,
  duplicate: undefined,
  conflict: 'conflict',
  invalid: 'invalid command',
  mismatch: 'command id reused with a different payload',
  unsupported: 'server does not know this command yet; retried after a server upgrade',
  blocked: 'waiting on an earlier failed command for the same item',
};

const holdFor = (status: CommandResultStatus): Pick<OutboxEntry, 'holdReason'> =>
  status === 'unsupported' || status === 'blocked' ? { holdReason: status } : {};

const withResult = (entry: OutboxEntry, result: CommandResult): OutboxEntry => {
  const state = STATE_FOR_STATUS[result.status];
  const { lastError: _drop, holdReason: _hold, ...rest } = entry;
  const error = result.error ?? DEFAULT_ERROR[result.status];
  return state === 'done' ? { ...rest, state } : { ...rest, state, lastError: error, ...holdFor(result.status) };
};

/** Apply server outcomes. Entries without a result keep their state (still `sent`). */
export const applyServerResults = (log: OutboxLog, results: readonly CommandResult[]): OutboxLog => {
  const byId = new Map(results.map((r) => [r.id, r] as const));
  return {
    ...log,
    entries: log.entries.map((e) => {
      const result = e.state === 'sent' ? byId.get(e.id) : undefined;
      return result ? withResult(e, result) : e;
    }),
  };
};

/** Keep the network error on in-flight entries for the Sync issues UI. */
export const noteSendError = (log: OutboxLog, ids: readonly string[], error: string): OutboxLog =>
  mapEntries(log, new Set(ids), (e) => ({ ...e, lastError: error }));

export const appliedOf = (log: OutboxLog): readonly AppliedRecord[] => log.applied ?? [];

/** Applied outcomes ever journaled; a read capturing this before its request saw records up to it. */
export const appliedMark = (log: OutboxLog): number => log.appliedCount ?? 0;

export const coverageOf = (log: OutboxLog): readonly CoverageLoss[] => log.coverageLost ?? [];

/** Did `entityKey` on `serverId` lose journal records its snapshot never acked? */
export const coverageLost = (log: OutboxLog, serverId: string, entityKey: string): boolean =>
  coverageOf(log).some((c) => c.serverId === serverId && c.entityKey === entityKey);

const toApplied = (e: OutboxEntry, now: Date, appliedSeq: number): AppliedRecord => ({
  id: e.id,
  seq: e.seq,
  kind: e.kind,
  payload: e.payload,
  entityKeys: e.entityKeys,
  serverId: e.serverId,
  firstSentAt: e.firstSentAt ?? e.createdAt,
  appliedAt: now.toISOString(),
  appliedSeq,
});

/** Marks for the entities of `evicted` (one per server + entity, latest mark wins). */
const withLosses = (log: OutboxLog, evicted: readonly AppliedRecord[], mark: number): readonly CoverageLoss[] => {
  const fresh = evicted.flatMap((r) => r.entityKeys.map((entityKey) => ({ serverId: r.serverId, entityKey, lostAtMark: mark })));
  const key = (c: CoverageLoss): string => `${c.serverId}\u0000${c.entityKey}`;
  return [...new Map([...coverageOf(log), ...fresh].map((c) => [key(c), c] as const)).values()];
};

/** Keep the journal under the cap; whatever drops leaves a coverage mark. */
const capJournal = (log: OutboxLog, applied: readonly AppliedRecord[], mark: number): Pick<OutboxLog, 'applied' | 'coverageLost'> => {
  const overflow = applied.length - APPLIED_JOURNAL_CAP;
  if (overflow <= 0) return { applied, ...(log.coverageLost ? { coverageLost: log.coverageLost } : {}) };
  return { applied: applied.slice(overflow), coverageLost: withLosses(log, applied.slice(0, overflow), mark) };
};

/**
 * Drop applied entries; journaled kinds move to `applied` in the same write,
 * each with the next appliedSeq. `nextSeq` is kept so seqs are never reused.
 */
export const compact = (log: OutboxLog, now: Date): OutboxLog => {
  const done = log.entries.filter((e) => e.state === 'done');
  if (done.length === 0) return log;
  const start = appliedMark(log);
  const journaled = done.filter((e) => JOURNALED_KINDS.has(e.kind)).map((e, i) => toApplied(e, now, start + i + 1));
  const mark = start + journaled.length;
  const capped = capJournal(log, [...appliedOf(log), ...journaled], mark);
  return { ...log, entries: log.entries.filter((e) => e.state !== 'done'), appliedCount: mark, ...capped };
};

/** A snapshot of `entityKey` read after `readMark` replaces whatever the dropped records held. */
export const clearCoverage = (log: OutboxLog, serverId: string, entityKey: string, readMark: number): OutboxLog => {
  const keep = coverageOf(log).filter((c) => !(c.serverId === serverId && c.entityKey === entityKey && readMark >= c.lostAtMark));
  return keep.length === coverageOf(log).length ? log : { ...log, coverageLost: keep };
};

const markKey = (serverId: string, entityKey: string): string => `${serverId}\u0000${entityKey}`;

export const settledMarksOf = (log: OutboxLog): readonly SettledMark[] => log.settledMarks ?? [];

/** Highest acked appliedSeq for one entity (0 when none). */
export const settledMark = (log: OutboxLog, serverId: string, entityKey: string): number =>
  settledMarksOf(log).find((m) => m.serverId === serverId && m.entityKey === entityKey)?.appliedSeq ?? 0;

/** Raise the marks of every entity the acked records touch; keep the highest SETTLED_MARKS_CAP. */
const raiseMarks = (log: OutboxLog, acked: readonly AppliedRecord[]): readonly SettledMark[] => {
  const byKey = new Map(settledMarksOf(log).map((m) => [markKey(m.serverId, m.entityKey), m] as const));
  for (const r of acked) {
    if (r.appliedSeq === undefined) continue;
    for (const entityKey of r.entityKeys) {
      const key = markKey(r.serverId, entityKey);
      if ((byKey.get(key)?.appliedSeq ?? 0) < r.appliedSeq) byKey.set(key, { serverId: r.serverId, entityKey, appliedSeq: r.appliedSeq });
    }
  }
  return [...byKey.values()].sort((a, b) => b.appliedSeq - a.appliedSeq).slice(0, SETTLED_MARKS_CAP);
};

/**
 * A snapshot writer incorporated these outcomes: drop them from the journal
 * and raise their entities' settled marks in the same write, so a slower
 * fetch that started before them can still be recognized as stale.
 */
export const ackApplied = (log: OutboxLog, ids: readonly string[]): OutboxLog => {
  const drop = new Set(ids);
  const applied = appliedOf(log);
  const acked = applied.filter((r) => drop.has(r.id));
  if (acked.length === 0) return log;
  return { ...log, applied: applied.filter((r) => !drop.has(r.id)), settledMarks: raiseMarks(log, acked) };
};

const REISSUABLE: ReadonlySet<OutboxEntryState> = new Set(['conflict', 'failed', 'stale']);

/**
 * Sync issues "Reissue": after the user fixed the cause, send the same payload
 * under a new command id (the old id's receipt would only replay the failure).
 * The entry keeps its seq, so ordering against later entries is unchanged.
 */
export const reissueEntry = (log: OutboxLog, id: string, newId: string): { log: OutboxLog; reissued: boolean } => {
  const target = log.entries.find((e) => e.id === id);
  if (!target || !REISSUABLE.has(target.state)) return { log, reissued: false };
  const { lastError: _e, firstSentAt: _f, holdReason: _h, ...rest } = target;
  const fresh: OutboxEntry = { ...rest, id: newId, state: 'pending', attempts: 0 };
  return { log: { ...log, entries: log.entries.map((e) => (e.id === id ? fresh : e)) }, reissued: true };
};

export type DiscardResult = { readonly removed: true } | { readonly removed: false; readonly reason: string };

const discardRefusal = (target: OutboxEntry | undefined, knownServerId: string | null): string | null => {
  if (!target) return 'no such pending change';
  if (target.state === 'done') return 'already applied on the server';
  const foreign = knownServerId !== null && target.serverId !== knownServerId;
  if (target.state === 'sent' && !foreign) return 'it may already be applied; wait for the server to answer';
  return null;
};

/**
 * Sync issues "Discard", or undo of a command that has not left the phone.
 * A `sent` entry may already be applied, so it stays, unless it belongs to
 * another server (quarantined): it can never be sent to this one.
 */
export const discardEntry = (
  log: OutboxLog,
  id: string,
  knownServerId: string | null,
): { log: OutboxLog; result: DiscardResult } => {
  const reason = discardRefusal(log.entries.find((e) => e.id === id), knownServerId);
  if (reason !== null) return { log, result: { removed: false, reason } };
  return { log: { ...log, entries: log.entries.filter((e) => e.id !== id) }, result: { removed: true } };
};

export const toCommand = (entry: OutboxEntry): OutboxCommand => ({
  id: entry.id,
  kind: entry.kind,
  payload: entry.payload,
  entityKeys: entry.entityKeys,
  ...(entry.baseRevision === undefined ? {} : { baseRevision: entry.baseRevision }),
  createdAt: entry.createdAt,
  serverId: entry.serverId,
  schemaVersion: entry.schemaVersion,
});

/**
 * Entries the projection should still apply on top of the server snapshot.
 * `stale` counts: like `sent`, it may or may not have applied.
 */
export const unsettled = (log: OutboxLog, serverId: string): OutboxEntry[] =>
  log.entries.filter((e) => e.serverId === serverId && (isDeliverable(e.state) || e.state === 'stale')).sort(bySeq);
