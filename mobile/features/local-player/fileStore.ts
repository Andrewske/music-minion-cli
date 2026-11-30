/** FileStore over expo-file-system: one directory in Paths.document, atomic writes. */
import { Directory, File, Paths } from 'expo-file-system';
import type { FileStore } from './seams';

const DIR_NAME = 'local-player';

function dir(): Directory {
  const d = new Directory(Paths.document, DIR_NAME);
  if (!d.exists) d.create({ intermediates: true, idempotent: true });
  return d;
}

/** Temp file + move, so process death never leaves a truncated file. */
function writeAtomic(name: string, text: string): void {
  const tmp = new File(dir(), `${name}.tmp`);
  if (tmp.exists) tmp.delete();
  tmp.create();
  tmp.write(text);
  const target = new File(dir(), name);
  if (target.exists) target.delete();
  tmp.move(target);
}

export const expoFileStore: FileStore = {
  read: async (name) => {
    const file = new File(dir(), name);
    return file.exists ? file.text() : null;
  },
  write: (name, text) => {
    try {
      writeAtomic(name, text);
    } catch {
      // A failed checkpoint only costs resume precision; playback goes on.
    }
  },
  remove: (name) => {
    const file = new File(dir(), name);
    if (file.exists) file.delete();
  },
};
