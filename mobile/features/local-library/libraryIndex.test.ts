import { describe, expect, it } from 'vitest';
import {
  buildLookupMaps,
  buildIndex,
  isIndexStale,
  lookupUri,
  parseStoredIndex,
  withoutUri,
} from './libraryIndex';

const ROOT = 'content://com.android.externalstorage.documents/tree/primary%3AMusic';

function sample() {
  const index = buildIndex(ROOT, [
    { relpath: 'EDM/2026/Song.mp3', uri: 'u-song' },
    { relpath: 'EDM/2026/A.mp3', uri: 'u-a-upper' },
    { relpath: 'EDM/2026/a.mp3', uri: 'u-a-lower' },
    { relpath: 'Céline.mp3', uri: 'u-celine' },
  ], 1000);
  return { index, caseFold: buildLookupMaps(index) };
}

describe('lookupUri', () => {
  it('matches exact relpaths', () => {
    const { index, caseFold } = sample();
    expect(lookupUri(index, caseFold, 'EDM/2026/Song.mp3')).toBe('u-song');
    expect(lookupUri(index, caseFold, 'EDM/2026/a.mp3')).toBe('u-a-lower');
  });

  it('normalizes NFC on both sides', () => {
    const { index, caseFold } = sample();
    expect(lookupUri(index, caseFold, 'Céline.mp3')).toBe('u-celine');
  });

  it('falls back case-insensitively only when unambiguous', () => {
    const { index, caseFold } = sample();
    expect(lookupUri(index, caseFold, 'edm/2026/SONG.mp3')).toBe('u-song');
    expect(lookupUri(index, caseFold, 'edm/2026/A.MP3')).toBeNull();
  });

  it('returns null without an index or relpath', () => {
    const { caseFold } = sample();
    expect(lookupUri(null, caseFold, 'x')).toBeNull();
    expect(lookupUri(sample().index, caseFold, null)).toBeNull();
    expect(lookupUri(sample().index, caseFold, 'EDM/missing.mp3')).toBeNull();
  });
});

describe('withoutUri', () => {
  it('drops the entry without mutating the original', () => {
    const { index } = sample();
    const next = withoutUri(index, 'u-song');
    expect(next.entries['EDM/2026/Song.mp3']).toBeUndefined();
    expect(next.count).toBe(3);
    expect(index.entries['EDM/2026/Song.mp3']).toBe('u-song');
  });
});

describe('lookupUri across picked folders', () => {
  const index = buildIndex(ROOT, [
    { relpath: 'EDM/2026/Jan 26/x.mp3', uri: 'u-x' },
    { relpath: 'EDM/2026/Feb 26/dup.mp3', uri: 'u-dup-1' },
    { relpath: 'Other/Feb 26/dup.mp3', uri: 'u-dup-2' },
  ], 1000);
  const maps = buildLookupMaps(index);

  it('matches when the picked folder sits above the pi root (Music vs Music/EDM)', () => {
    expect(lookupUri(index, maps, '2026/Jan 26/x.mp3')).toBe('u-x');
  });

  it('matches when the picked folder sits below the pi root', () => {
    const deep = buildIndex(ROOT, [{ relpath: 'Jan 26/x.mp3', uri: 'u-x' }], 1000);
    expect(lookupUri(deep, buildLookupMaps(deep), '2026/Jan 26/x.mp3')).toBe('u-x');
  });

  it('returns null for ambiguous suffixes and bare filenames', () => {
    expect(lookupUri(index, maps, 'Feb 26/dup.mp3')).toBeNull();
    expect(lookupUri(index, maps, 'x.mp3')).toBeNull();
  });
});

describe('isIndexStale / parseStoredIndex', () => {
  it('is stale when missing or older than the max age', () => {
    const { index } = sample();
    expect(isIndexStale(null, 0, 10)).toBe(true);
    expect(isIndexStale(index, 1005, 10)).toBe(false);
    expect(isIndexStale(index, 1011, 10)).toBe(true);
  });

  it('round-trips through JSON and rejects junk', () => {
    const { index } = sample();
    expect(parseStoredIndex(JSON.parse(JSON.stringify(index)))).toEqual(index);
    expect(parseStoredIndex(null)).toBeNull();
    expect(parseStoredIndex({ ...index, schemaVersion: 99 })).toBeNull();
    expect(parseStoredIndex({ ...index, entries: null })).toBeNull();
  });
});
