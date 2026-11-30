/** Display helpers for the Settings > Local music section. */
import { parseSafUri } from './relpath';

/** `primary:Music/EDM` -> `Music/EDM`; the raw URI when it isn't a SAF tree. */
export function describeRoot(rootUri: string): string {
  const parts = parseSafUri(rootUri);
  if (!parts) return rootUri;
  const id = parts.documentId ?? parts.treeId;
  const colon = id.indexOf(':');
  const path = colon >= 0 ? id.slice(colon + 1) : id;
  return path || 'Internal storage';
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function formatIndexedAgo(indexedAt: number, now: number): string {
  const age = Math.max(0, now - indexedAt);
  if (age < MINUTE) return 'just now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)} min ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)} h ago`;
  const days = Math.floor(age / DAY);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function formatFileCount(count: number): string {
  return `${count.toLocaleString('en-US')} audio file${count === 1 ? '' : 's'}`;
}
