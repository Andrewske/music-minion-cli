/**
 * App instance of the local music library store, wired to expo-file-system
 * (SAF picker, directory listing, index file in Paths.document).
 */
import { createLocalLibraryStore } from '../features/local-library/localLibraryStore';
import {
  listSafDirectory,
  loadIndexFile,
  pickLibraryRoot,
  saveIndexFile,
} from '../features/local-library/safStorage';

export const useLocalLibraryStore = createLocalLibraryStore({
  list: listSafDirectory,
  pickRoot: pickLibraryRoot,
  loadIndex: loadIndexFile,
  saveIndex: saveIndexFile,
  now: () => Date.now(),
});

/** True when this backend relpath has a file on the device. Re-renders on index changes. */
export function useIsOnDevice(relpath: string | null | undefined): boolean {
  return useLocalLibraryStore((s) => s.lookup(relpath) !== null);
}
