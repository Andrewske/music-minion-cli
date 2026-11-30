import {
  DEFAULT_SCHEMA_VERSION,
  type AppendContext,
  type CommandResult,
  type CommandResultStatus,
  type OutboxCommand,
  type OutboxCommandInput,
  type OutboxEntry,
  type OutboxEntryState,
  type OutboxLog,
} from './outboxTypes';

/** Pure reducers over the outbox log. Every function returns a new log. */

export const appendEntry = (
  log: OutboxLog,
  input: OutboxCommandInput,
  ctx: AppendContext,
): OutboxLog => {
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
  return { nextSeq: log.nextSeq + 1, entries: [...log.entries, entry] };
};

const bySeq = (a: OutboxEntry, b: OutboxEntry): number => a.seq - b.seq;

const isBlocking = (state: OutboxEntryState): boolean =>
  state === 'conflict' || state === 'failed';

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
 * Keep at most one entry per entity chain in a batch. If an earlier entry
 * conflicts, the server would otherwise apply its dependents in the same
 * request before the phone could block them. Deferral is transitive so seq
 * order holds per entity.
 */
const onePerEntity = (ordered: readonly OutboxEntry[], limit: number): OutboxEntry[] => {
  const taken = new Set<string>();
  const deferred = new Set<string>();
  const batch: OutboxEntry[] = [];
  for (const entry of ordered) {
    if (batch.length >= limit) break;
    const clash = sharesKey(entry.entityKeys, taken) || sharesKey(entry.entityKeys, deferred);
    entry.entityKeys.forEach((k) => (clash ? deferred : taken).add(k));
    if (!clash) batch.push(entry);
  }
  return batch;
};

/**
 * Next commands to send, strictly in seq order. `sent` entries are included:
 * their earlier result was lost, and the server receipt makes a resend safe.
 */
export const nextBatch = (log: OutboxLog, serverId: string, limit: number): OutboxEntry[] => {
  const blocked = blockedIds(log, serverId);
  const ready = log.entries
    .filter((e) => e.serverId === serverId && isDeliverable(e.state) && !blocked.has(e.id))
    .sort(bySeq);
  return onePerEntity(ready, limit);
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

export const markSent = (log: OutboxLog, ids: readonly string[]): OutboxLog =>
  mapEntries(log, new Set(ids), (e) => ({ ...e, state: 'sent', attempts: e.attempts + 1 }));

const STATE_FOR_STATUS: Record<CommandResultStatus, OutboxEntryState> = {
  applied: 'done',
  duplicate: 'done',
  conflict: 'conflict',
  invalid: 'failed',
  mismatch: 'failed',
};

const DEFAULT_ERROR: Record<CommandResultStatus, string | undefined> = {
  applied: undefined,
  duplicate: undefined,
  conflict: 'conflict',
  invalid: 'invalid command',
  mismatch: 'command id reused with a different payload',
};

const withResult = (entry: OutboxEntry, result: CommandResult): OutboxEntry => {
  const state = STATE_FOR_STATUS[result.status];
  const { lastError: _drop, ...rest } = entry;
  const error = result.error ?? DEFAULT_ERROR[result.status];
  return state === 'done' ? { ...rest, state } : { ...rest, state, lastError: error };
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

/** Drop applied entries. `nextSeq` is kept so seqs are never reused. */
export const compact = (log: OutboxLog): OutboxLog => ({
  ...log,
  entries: log.entries.filter((e) => e.state !== 'done'),
});

/** Sync issues "retry": a conflict/failed entry goes back to pending. */
export const retryEntry = (log: OutboxLog, id: string): OutboxLog =>
  mapEntries(log, new Set([id]), (e) => (isBlocking(e.state) ? { ...e, state: 'pending' } : e));

/**
 * Sync issues "discard", or undo of a command that has not left the phone.
 * Only pending/conflict/failed entries can go: a `sent` one may already be applied.
 */
export const discardEntry = (log: OutboxLog, id: string): { log: OutboxLog; removed: boolean } => {
  const target = log.entries.find((e) => e.id === id);
  if (!target || target.state === 'sent' || target.state === 'done') return { log, removed: false };
  return { log: { ...log, entries: log.entries.filter((e) => e.id !== id) }, removed: true };
};

export const toCommand = (entry: OutboxEntry): OutboxCommand => ({
  id: entry.id,
  kind: entry.kind,
  payload: entry.payload,
  ...(entry.baseRevision === undefined ? {} : { baseRevision: entry.baseRevision }),
  createdAt: entry.createdAt,
  serverId: entry.serverId,
  schemaVersion: entry.schemaVersion,
});

/** Entries the projection should still apply on top of the server snapshot. */
export const unsettled = (log: OutboxLog, serverId: string): OutboxEntry[] =>
  log.entries.filter((e) => e.serverId === serverId && isDeliverable(e.state)).sort(bySeq);
