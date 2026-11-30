/**
 * File-backed `OutboxStorage` for the drainer: the whole log as one JSON file
 * in `Paths.document/offline/`, written atomically. The drainer serializes
 * load/save itself, so this adapter has a single writer.
 */
import { readJsonFile, writeJsonFile } from '../storage/jsonFile';
import type { OutboxStorage } from './drainer';
import { EMPTY_LOG, type AppliedRecord, type OutboxEntry, type OutboxLog } from './outboxTypes';

export const OUTBOX_FILENAME = 'outbox.json';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const isEntry = (v: unknown): v is OutboxEntry =>
  isRecord(v) &&
  typeof v.id === 'string' &&
  typeof v.seq === 'number' &&
  typeof v.kind === 'string' &&
  typeof v.serverId === 'string' &&
  typeof v.state === 'string' &&
  Array.isArray(v.entityKeys);

const isApplied = (v: unknown): v is AppliedRecord =>
  isRecord(v) && typeof v.id === 'string' && typeof v.kind === 'string' && typeof v.serverId === 'string' &&
  typeof v.appliedAt === 'string' && typeof v.firstSentAt === 'string' && Array.isArray(v.entityKeys);

/**
 * Validate a stored log. Unlike the library index, an outbox can't be rebuilt,
 * so a malformed file throws (the drainer then fails loudly) instead of being
 * silently replaced with an empty log.
 */
export const parseStoredLog = (raw: unknown): OutboxLog => {
  if (raw === null) return EMPTY_LOG;
  if (!isRecord(raw) || typeof raw.nextSeq !== 'number' || !Array.isArray(raw.entries)) {
    throw new Error(`outbox file ${OUTBOX_FILENAME}: unexpected shape (keys: ${isRecord(raw) ? Object.keys(raw).join(',') : typeof raw})`);
  }
  const bad = raw.entries.findIndex((e) => !isEntry(e));
  if (bad >= 0) throw new Error(`outbox file ${OUTBOX_FILENAME}: entry ${bad} is malformed`);
  const entries = raw.entries as OutboxEntry[];
  if (!Array.isArray(raw.applied)) return { nextSeq: raw.nextSeq, entries };
  return { nextSeq: raw.nextSeq, entries, applied: raw.applied.filter(isApplied) };
};

export const createFileOutboxStorage = (filename: string = OUTBOX_FILENAME): OutboxStorage => ({
  load: async () => parseStoredLog(await readJsonFile(filename)),
  save: (log) => writeJsonFile(filename, log),
});
