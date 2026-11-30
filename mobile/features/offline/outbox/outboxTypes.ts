/**
 * Durable offline command log (docs/offline-mobile-plan.md, Decision 2).
 *
 * The log is plain JSON data so a storage adapter can write it as an array or
 * JSON lines. `nextSeq` lives beside the entries so compaction never reuses a seq.
 */

/**
 * - pending: not sent yet (or held: see `holdReason`).
 * - sent: handed to the server, outcome unknown; resent with the same id.
 * - done: applied; compacted away.
 * - conflict / failed: the server's receipt says it can't apply. Resending the
 *   same id only replays that receipt: the user reissues (new id) or discards.
 * - stale: still `sent` STALE_SENT_AFTER_MS after its first send, so the server may have pruned
 *   its receipt and a resend could apply twice. Needs reissue or discard.
 */
export type OutboxEntryState = 'pending' | 'sent' | 'done' | 'conflict' | 'failed' | 'stale';

/** Why a pending entry is waiting after a send: the server answered without applying it. */
export type HoldReason = 'unsupported' | 'blocked';

export interface OutboxEntry {
  /** Client uuid; the server receipt key. Never changes across retries. */
  readonly id: string;
  /** Strictly increasing append order; the drainer replays in this order. */
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly baseRevision?: number;
  /** ISO-8601 UTC. */
  readonly createdAt: string;
  /** Server identity the entry was written against (`/health` server_id). */
  readonly serverId: string;
  readonly schemaVersion: number;
  readonly attempts: number;
  readonly state: OutboxEntryState;
  readonly lastError?: string;
  /**
   * ISO-8601 UTC of the first time the drainer handed this entry to the server.
   * The receipt horizon counts from here: a receipt is created no earlier than
   * the first send, so later attempts must not reset the clock.
   */
  readonly firstSentAt?: string;
  readonly holdReason?: HoldReason;
  /** Entities the command touches, e.g. `bucket:abc`, `playlist:12`. */
  readonly entityKeys: readonly string[];
}

/**
 * Applied journal: a command the server confirmed (applied / duplicate),
 * moved here by compaction in the same atomic log write. It stays until the
 * snapshot that shows its entity has incorporated it and acks it
 * (`ackApplied`): success is never inferred from an entry disappearing, and
 * a crash between compaction and the snapshot write loses nothing.
 * Only `JOURNALED_KINDS` are kept; nothing else reads the others back.
 */
export interface AppliedRecord {
  readonly id: string;
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
  readonly serverId: string;
  /** ISO: the server applied it no earlier than this (first send). */
  readonly firstSentAt: string;
  /** ISO: client time the result was recorded; the server applied it no later. */
  readonly appliedAt: string;
  /**
   * Position in the log's applied counter (`OutboxLog.appliedCount`). A read
   * that captured the counter at `m` before its request was sent saw every
   * record with appliedSeq <= m (the server applied them before it recorded
   * them). Absent on records written before round 3.
   */
  readonly appliedSeq?: number;
}

/**
 * The journal hit APPLIED_JOURNAL_CAP and dropped records of `entityKey`
 * before any snapshot acked them: that entity's prepared copy may miss them.
 * Cleared by a snapshot of the entity read after `lostAtMark`.
 */
export interface CoverageLoss {
  readonly serverId: string;
  readonly entityKey: string;
  /** `appliedCount` when the records were dropped. */
  readonly lostAtMark: number;
}

/**
 * Highest appliedSeq of an entity whose journal records were acked: the
 * snapshot copy already shows it, and the record is gone from the journal.
 * A fetch of that entity whose request started before this mark (captured
 * applied mark below it) may predate the change and is rejected.
 */
export interface SettledMark {
  readonly serverId: string;
  readonly entityKey: string;
  readonly appliedSeq: number;
}

/** Settled marks kept (highest first): far more entities than one phone prepares. */
export const SETTLED_MARKS_CAP = 500;

export interface OutboxLog {
  readonly nextSeq: number;
  readonly entries: readonly OutboxEntry[];
  /** Unacked applied outcomes, oldest first. Absent = empty (older files). */
  readonly applied?: readonly AppliedRecord[];
  /** Applied outcomes ever journaled (monotonic, survives acks). Absent = 0. */
  readonly appliedCount?: number;
  /** Entities whose journal records were dropped at the cap. Absent = none. */
  readonly coverageLost?: readonly CoverageLoss[];
  /** Per-entity watermark of acked records. Absent = none. */
  readonly settledMarks?: readonly SettledMark[];
}

/** Kinds whose applied outcomes prepared snapshots must fold in (comparisons, organizer). */
export const JOURNALED_KINDS: ReadonlySet<string> = new Set([
  'comparison.record',
  'comparison.undo',
  'bucket.assign',
  'bucket.unassign',
]);

/**
 * Past this the oldest records drop, so a journal nobody acks (entity no
 * longer prepared, another server) stays bounded. A drop is never silent:
 * it leaves a `CoverageLoss` mark that blocks offline use of that entity's
 * snapshot until a fresh one is read.
 */
export const APPLIED_JOURNAL_CAP = 2000;

/** What the UI hands the outbox; the rest is filled in by `appendEntry`. */
export interface OutboxCommandInput {
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
  readonly baseRevision?: number;
  readonly schemaVersion?: number;
}

/**
 * Options for `enqueueCommand(kind, payload, entityKeys, opts?)`.
 * - serverId: identity of the server the command's data came from (a prepared
 *   snapshot's serverId, or the server a play started on). Default: the
 *   connectivity store's knownServerId.
 * - id: a stable command id from the caller (e.g. the play recorder's play
 *   id). Appending an id already in the log is a no-op that returns the
 *   existing entry, so repeated appends are idempotent.
 */
export interface EnqueueOptions {
  readonly serverId?: string;
  readonly id?: string;
}

export interface AppendContext {
  readonly id: string;
  readonly now: Date;
  readonly serverId: string;
}

/** Wire shape for `POST /api/offline/commands`. */
export interface OutboxCommand {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
  readonly baseRevision?: number;
  readonly createdAt: string;
  readonly serverId: string;
  readonly schemaVersion: number;
}

/**
 * Per-command server outcome.
 * - applied / duplicate: done (duplicate = receipt already stored).
 * - conflict: precondition failed (stale baseRevision, entity gone).
 * - invalid: validation error; retrying the same command cannot succeed.
 * - mismatch: same id was stored with a different payload hash.
 * - unsupported: server doesn't know the kind (older server); no receipt, retry later.
 * - blocked: skipped because an earlier command in the batch failed on a shared
 *   entity; no receipt. The earlier failure blocks it client-side too.
 */
export type CommandResultStatus =
  | 'applied'
  | 'duplicate'
  | 'conflict'
  | 'invalid'
  | 'mismatch'
  | 'unsupported'
  | 'blocked';

export interface CommandResult {
  readonly id: string;
  readonly status: CommandResultStatus;
  readonly error?: string;
}

/**
 * The pi prunes command receipts after RECEIPT_RETENTION_DAYS = 90
 * (web/backend/offline/engine.py). A `sent` entry first sent longer ago
 * than this horizon becomes `stale` instead of being resent: past 90 days the
 * receipt may be gone and the server would apply the command again. The
 * 10-day margin covers clock skew and a late nightly prune.
 */
export const STALE_SENT_AFTER_DAYS = 80;
export const STALE_SENT_AFTER_MS = STALE_SENT_AFTER_DAYS * 24 * 60 * 60 * 1000;

export const EMPTY_LOG: OutboxLog = { nextSeq: 1, entries: [] };
export const DEFAULT_SCHEMA_VERSION = 1;
