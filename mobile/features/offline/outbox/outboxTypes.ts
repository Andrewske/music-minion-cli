/**
 * Durable offline command log (docs/offline-mobile-plan.md, Decision 2).
 *
 * The log is plain JSON data so a storage adapter can write it as an array or
 * JSON lines. `nextSeq` lives beside the entries so compaction never reuses a seq.
 */

export type OutboxEntryState = 'pending' | 'sent' | 'done' | 'conflict' | 'failed';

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
  /** Entities the command touches, e.g. `bucket:abc`, `playlist:12`. */
  readonly entityKeys: readonly string[];
}

export interface OutboxLog {
  readonly nextSeq: number;
  readonly entries: readonly OutboxEntry[];
}

/** What the UI hands the outbox; the rest is filled in by `appendEntry`. */
export interface OutboxCommandInput {
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
  readonly baseRevision?: number;
  readonly schemaVersion?: number;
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

export const EMPTY_LOG: OutboxLog = { nextSeq: 1, entries: [] };
export const DEFAULT_SCHEMA_VERSION = 1;
