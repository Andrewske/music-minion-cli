/**
 * Crash-safe JSON files under `Paths.document/offline/`, shared by the outbox
 * log and the prepared snapshots. Storage is `durableFile` generations: a
 * write never deletes the last committed copy before its successor exists,
 * and a read never writes.
 */
import { readDurable, removeDurable, writeDurable, type DirFs, type Parse } from './durableFile';
import { createExpoDirFs } from './expoDirFs';

export const OFFLINE_DIR = 'offline';

export interface JsonFiles {
  /** Parsed JSON from the newest complete copy of `name`; null when absent; throws when all copies are corrupt. */
  readonly read: (name: string) => Promise<unknown>;
  readonly write: (name: string, value: unknown) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
}

const parseJson: Parse<unknown> = (text) => JSON.parse(text) as unknown;

export const createJsonFiles = (fs: DirFs): JsonFiles => ({
  read: (name) => readDurable(fs, name, parseJson),
  write: (name, value) => writeDurable(fs, name, JSON.stringify(value), parseJson),
  remove: async (name) => removeDurable(fs, name),
});

const offlineFiles = createJsonFiles(createExpoDirFs(OFFLINE_DIR));

export const readJsonFile = (name: string): Promise<unknown> => offlineFiles.read(name);
export const writeJsonFile = (name: string, value: unknown): Promise<void> => offlineFiles.write(name, value);
export const deleteJsonFile = (name: string): Promise<void> => offlineFiles.remove(name);
