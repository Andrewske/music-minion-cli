/**
 * FileStore over expo-file-system: one directory in Paths.document, written as
 * `durableFile` generations so process death never loses the last checkpoint.
 */
import { jsonText, readDurable, removeDurable, writeDurable, type DirFs } from '../offline/storage/durableFile';
import { createExpoDirFs } from '../offline/storage/expoDirFs';
import type { FileStore } from './seams';

const DIR_NAME = 'local-player';

export const createDurableFileStore = (fs: DirFs): FileStore => ({
  // Every copy broken = no checkpoint: playback restarts from the queue file or fresh.
  read: (name) => readDurable(fs, name, jsonText).catch(() => null),
  write: (name, text) => {
    // A failed checkpoint only costs resume precision; playback goes on.
    writeDurable(fs, name, text, jsonText).catch(() => undefined);
  },
  remove: (name) => removeDurable(fs, name),
});

export const expoFileStore: FileStore = createDurableFileStore(createExpoDirFs(DIR_NAME));
