/**
 * expo-file-system glue for the local library: the SAF directory lister, the
 * folder picker and the index file. Kept apart from the pure modules so tests
 * never load native code.
 *
 * The index is a JSON file in Paths.document, not AsyncStorage: Android's
 * AsyncStorage rows cap near 2 MB and a full library index can exceed that.
 */
import { Directory, File, Paths } from 'expo-file-system';
import type { DirectoryLister, ListedChild } from './indexer';
import { parseStoredIndex } from './libraryIndex';
import type { LocalIndex } from './libraryIndex';

const INDEX_FILENAME = 'local-library-index.json';

export const listSafDirectory: DirectoryLister = (uri: string): ListedChild[] =>
  new Directory(uri).list().map((child) => ({ uri: child.uri, isDirectory: child instanceof Directory }));

/** Opens the SAF tree picker (takes a persistable grant). Null on cancel. */
export async function pickLibraryRoot(): Promise<string | null> {
  try {
    const dir = await Directory.pickDirectoryAsync();
    return dir.uri;
  } catch (err) {
    if (err instanceof Error && /cancel/i.test(err.message)) return null;
    throw err;
  }
}

function indexFile(): File {
  return new File(Paths.document, INDEX_FILENAME);
}

export async function loadIndexFile(): Promise<LocalIndex | null> {
  const file = indexFile();
  if (!file.exists) return null;
  try {
    return parseStoredIndex(JSON.parse(await file.text()));
  } catch {
    return null; // corrupt or half-written file: re-index rebuilds it
  }
}

/** Write via a temp file + move so a crash never leaves a truncated index. */
export function saveIndexFile(index: LocalIndex): void {
  const tmp = new File(Paths.document, `${INDEX_FILENAME}.tmp`);
  if (tmp.exists) tmp.delete();
  tmp.create();
  tmp.write(JSON.stringify(index));
  const target = indexFile();
  if (target.exists) target.delete();
  tmp.move(target);
}

export function deleteIndexFile(): void {
  const file = indexFile();
  if (file.exists) file.delete();
}
