/**
 * Recursive walk of the picked SAF tree into index entries.
 *
 * The directory lister is injected (see safLister.ts for the expo-file-system
 * one) so the walk and its filters are testable without native modules.
 * Listing is a synchronous native call per directory, so the walk yields to
 * the event loop between directories to keep the UI responsive.
 */
import { basename, relpathFromDocumentUri } from './relpath';
import type { IndexEntry } from './libraryIndex';

export interface ListedChild {
  uri: string;
  isDirectory: boolean;
}

export type DirectoryLister = (uri: string) => ListedChild[];

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3', 'm4a', 'aac', 'flac', 'wav', 'aif', 'aiff', 'ogg', 'opus',
]);

const SKIPPED_DIRS: ReadonlySet<string> = new Set(['.stversions', '.stfolder']);

/** Syncthing conflict copies: `name.sync-conflict-20260101-120000-ABCDEF.mp3`. */
function isSyncConflict(name: string): boolean {
  return name.includes('.sync-conflict-');
}

export function shouldSkipDirectory(name: string): boolean {
  return SKIPPED_DIRS.has(name) || name.startsWith('_Serato_') || isSyncConflict(name);
}

export function isIndexableAudioFile(name: string): boolean {
  if (isSyncConflict(name) || name.startsWith('.')) return false;
  const dot = name.lastIndexOf('.');
  return dot > 0 && AUDIO_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export interface WalkResult {
  entries: IndexEntry[];
  /** Children whose URI could not be mapped to a relpath (foreign provider etc.). */
  unmapped: number;
}

/** Classify one listed child: recurse into it, index it, or ignore it. */
function classify(rootUri: string, child: ListedChild): { kind: 'dir' | 'file' | 'skip' | 'unmapped'; relpath?: string } {
  const relpath = relpathFromDocumentUri(rootUri, child.uri);
  if (relpath === null) return { kind: 'unmapped' };
  const name = basename(relpath);
  if (child.isDirectory) return shouldSkipDirectory(name) ? { kind: 'skip' } : { kind: 'dir' };
  return isIndexableAudioFile(name) ? { kind: 'file', relpath } : { kind: 'skip' };
}

/** Breadth-first walk from the picked root; returns every indexable audio file. */
export async function walkLibrary(rootUri: string, list: DirectoryLister): Promise<WalkResult> {
  const entries: IndexEntry[] = [];
  const pending: string[] = [rootUri];
  let unmapped = 0;
  while (pending.length > 0) {
    const dirUri = pending.shift() as string;
    for (const child of list(dirUri)) {
      const { kind, relpath } = classify(rootUri, child);
      if (kind === 'dir') pending.push(child.uri);
      else if (kind === 'file' && relpath) entries.push({ relpath, uri: child.uri });
      else if (kind === 'unmapped') unmapped += 1;
    }
    await yieldToEventLoop();
  }
  return { entries, unmapped };
}
