/**
 * File-backed `OutboxStorage` for the drainer: the whole log as one JSON file
 * in `Paths.document/offline/`, written as durable generations. The drainer
 * serializes load/save itself, so this adapter has a single writer.
 *
 * The full schema check (`parseStoredLog`) is what the generation layer uses
 * to pick the copy to read and the older copy to keep, so a sealed file that
 * is valid JSON but not a usable outbox is never chosen or kept as fallback.
 */
import { readCheckedJsonFile, writeCheckedJsonFile } from '../storage/jsonFile';
import type { OutboxStorage } from './drainer';
import { EMPTY_LOG, type AppliedRecord, type CoverageLoss, type OutboxEntry, type OutboxLog, type SettledMark } from './outboxTypes';

export const OUTBOX_FILENAME = 'outbox.json';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isInt = (v: unknown): v is number => Number.isInteger(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const optional = (v: unknown, check: (x: unknown) => boolean): boolean => v === undefined || check(v);

const STATES: ReadonlySet<unknown> = new Set(['pending', 'sent', 'done', 'conflict', 'failed', 'stale']);
const HOLDS: ReadonlySet<unknown> = new Set(['unsupported', 'blocked']);

const isEntry = (v: unknown): v is OutboxEntry =>
  isRecord(v) && isString(v.id) && isInt(v.seq) && isString(v.kind) && 'payload' in v &&
  isString(v.createdAt) && isString(v.serverId) && isInt(v.schemaVersion) && isInt(v.attempts) &&
  STATES.has(v.state) && isStringList(v.entityKeys) &&
  optional(v.lastError, isString) && optional(v.firstSentAt, isString) &&
  optional(v.holdReason, (x) => HOLDS.has(x)) && optional(v.baseRevision, (x) => typeof x === 'number');

const isApplied = (v: unknown): v is AppliedRecord =>
  isRecord(v) && isString(v.id) && isInt(v.seq) && isString(v.kind) && isStringList(v.entityKeys) &&
  isString(v.serverId) && isString(v.appliedAt) && isString(v.firstSentAt) && optional(v.appliedSeq, isInt);

const isCoverageLoss = (v: unknown): v is CoverageLoss =>
  isRecord(v) && isString(v.serverId) && isString(v.entityKey) && isInt(v.lostAtMark);

const isSettledMark = (v: unknown): v is SettledMark =>
  isRecord(v) && isString(v.serverId) && isString(v.entityKey) && isInt(v.appliedSeq);

const shapeError = (what: string): Error => new Error(`outbox file ${OUTBOX_FILENAME}: ${what}`);

/** Throws naming the first element of `list` that fails `check`. */
const checkAll = <T>(list: unknown, check: (v: unknown) => v is T, label: string): T[] | undefined => {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) throw shapeError(`${label} list is not an array`);
  const bad = list.findIndex((x) => !check(x));
  if (bad >= 0) throw shapeError(`${label} ${bad} is malformed`);
  return list as T[];
};

/**
 * Validate a stored log. Unlike the library index, an outbox can't be rebuilt,
 * so a malformed file throws (an older generation is used if one is valid;
 * otherwise the drainer fails loudly) instead of being replaced with an empty log.
 */
export const parseStoredLog = (raw: unknown): OutboxLog => {
  if (raw === null) return EMPTY_LOG;
  if (!isRecord(raw) || !isInt(raw.nextSeq) || !Array.isArray(raw.entries)) {
    throw shapeError(`unexpected shape (keys: ${isRecord(raw) ? Object.keys(raw).join(',') : typeof raw})`);
  }
  if (!optional(raw.appliedCount, isInt)) throw shapeError('appliedCount is not an integer');
  const entries = checkAll(raw.entries, isEntry, 'entry') ?? [];
  const applied = checkAll(raw.applied, isApplied, 'applied record');
  const coverageLost = checkAll(raw.coverageLost, isCoverageLoss, 'coverage mark');
  const settledMarks = checkAll(raw.settledMarks, isSettledMark, 'settled mark');
  return {
    nextSeq: raw.nextSeq,
    entries,
    ...(applied ? { applied } : {}),
    ...(isInt(raw.appliedCount) ? { appliedCount: raw.appliedCount } : {}),
    ...(coverageLost ? { coverageLost } : {}),
    ...(settledMarks ? { settledMarks } : {}),
  };
};

export const createFileOutboxStorage = (filename: string = OUTBOX_FILENAME): OutboxStorage => ({
  load: async () => (await readCheckedJsonFile(filename, parseStoredLog)) ?? EMPTY_LOG,
  save: (log) => writeCheckedJsonFile(filename, log, parseStoredLog),
});
