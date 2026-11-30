/** `DirFs` over one directory in expo-file-system's `Paths.document`. */
import { Directory, File, Paths } from 'expo-file-system';
import type { DirFs } from './durableFile';

export const createExpoDirFs = (dirName: string): DirFs => {
  const dir = (): Directory => new Directory(Paths.document, dirName);
  const ensureDir = (): Directory => {
    const d = dir();
    if (!d.exists) d.create({ intermediates: true, idempotent: true });
    return d;
  };
  return {
    list: () => {
      const d = dir();
      return d.exists ? d.list().map((entry) => entry.name) : [];
    },
    read: (name) => new File(dir(), name).text(),
    // `create` throws if the file exists: a generation is never overwritten.
    write: (name, text) => {
      const file = new File(ensureDir(), name);
      file.create();
      file.write(text);
    },
    remove: (name) => {
      const file = new File(dir(), name);
      if (file.exists) file.delete();
    },
  };
};
