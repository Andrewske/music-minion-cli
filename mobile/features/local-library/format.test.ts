import { describe, expect, it } from 'vitest';
import { describeRoot, formatFileCount, formatIndexedAgo } from './format';

describe('describeRoot', () => {
  it('shows the folder path of a SAF tree', () => {
    expect(describeRoot('content://com.android.externalstorage.documents/tree/primary%3AMusic/')).toBe('Music');
    expect(describeRoot('content://com.android.externalstorage.documents/tree/primary%3A')).toBe('Internal storage');
    expect(describeRoot('file:///x')).toBe('file:///x');
  });
});

describe('formatIndexedAgo / formatFileCount', () => {
  it('formats ages', () => {
    expect(formatIndexedAgo(0, 30_000)).toBe('just now');
    expect(formatIndexedAgo(0, 5 * 60_000)).toBe('5 min ago');
    expect(formatIndexedAgo(0, 3 * 3_600_000)).toBe('3 h ago');
    expect(formatIndexedAgo(0, 24 * 3_600_000)).toBe('1 day ago');
  });

  it('formats counts', () => {
    expect(formatFileCount(1)).toBe('1 audio file');
    expect(formatFileCount(1234)).toBe('1,234 audio files');
  });
});
