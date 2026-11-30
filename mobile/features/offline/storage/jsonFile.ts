/**
 * Crash-safe JSON files under `Paths.document/offline/`, shared by the outbox
 * log and the prepared snapshots. Storage is `durableFile` generations: a
 * write never deletes the last committed copy before its successor exists,
 * and a read never writes.
 */
import { logWarning } from '../../diagnostics/logger';
import { readDurable, removeDurable, writeDurable, type DirFs, type Parse } from './durableFile';
import { createExpoDirFs } from './expoDirFs';

export const OFFLINE_DIR = 'offline';

export interface JsonFiles {
  /** Parsed JSON from the newest complete copy of `name`; null when absent; throws when all copies are corrupt. */
  readonly read: (name: string) => Promise<unknown>;
  readonly write: (name: string, value: unknown) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  /** `read`, but a copy counts only if `validate` accepts it (full schema, not just JSON). */
  readonly readChecked: <T>(name: string, validate: (raw: unknown) => T) => Promise<T | null>;
  /** `write`, pruning with `validate` so only a schema-valid older copy is kept as the fallback. */
  readonly writeChecked: <T>(name: string, value: unknown, validate: (raw: unknown) => T) => Promise<void>;
}

const parseJson: Parse<unknown> = (text) => JSON.parse(text) as unknown;
const checked = <T>(validate: (raw: unknown) => T): Parse<T> => (text) => validate(JSON.parse(text) as unknown);
const warn = (message: string): void => logWarning('offline-storage', message);

export const createJsonFiles = (fs: DirFs): JsonFiles => ({
  read: (name) => readDurable(fs, name, parseJson),
  write: (name, value) => writeDurable(fs, name, JSON.stringify(value), parseJson, warn),
  remove: async (name) => removeDurable(fs, name),
  readChecked: (name, validate) => readDurable(fs, name, checked(validate)),
  writeChecked: (name, value, validate) => writeDurable(fs, name, JSON.stringify(value), checked(validate), warn),
});

const offlineFiles = createJsonFiles(createExpoDirFs(OFFLINE_DIR));

export const readCheckedJsonFile = <T>(name: string, validate: (raw: unknown) => T): Promise<T | null> => offlineFiles.readChecked(name, validate);
export const writeCheckedJsonFile = <T>(name: string, value: unknown, validate: (raw: unknown) => T): Promise<void> =>
  offlineFiles.writeChecked(name, value, validate);

export const readJsonFile = (name: string): Promise<unknown> => offlineFiles.read(name);
export const writeJsonFile = (name: string, value: unknown): Promise<void> => offlineFiles.write(name, value);
export const deleteJsonFile = (name: string): Promise<void> => offlineFiles.remove(name);
