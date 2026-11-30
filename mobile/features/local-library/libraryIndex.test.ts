import { describe, expect, it } from 'vitest';
import {
  buildCaseFoldMap,
  buildIndex,
  isIndexStale,
  lookupUri,
  parseStoredIndex,
  withoutRelpath,
} from './libraryIndex';

const ROOT = 'content://com.android.externalstorage.documents/tree/primary%3AMusic';

function sample() {
  const index = buildIndex(ROOT, [
    { relpath: 'EDM/2026/Song.mp3', uri: 'u-song' },
    { relpath: 'EDM/2026/A.mp3', uri: 'u-a-upper' },
    { relpath: 'EDM/2026/a.mp3', uri: 'u-a-lower' },
    { relpath: 'Céline.mp3', uri: 'u-celine' },
  ], 1000);
  return { index, caseFold: buildCaseFoldMap(index) };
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

describe('withoutRelpath', () => {
  it('drops the entry without mutating the original', () => {
    const { index } = sample();
    const next = withoutRelpath(index, 'EDM/2026/Song.mp3');
    expect(next.entries['EDM/2026/Song.mp3']).toBeUndefined();
    expect(next.count).toBe(3);
    expect(index.entries['EDM/2026/Song.mp3']).toBe('u-song');
  });

  it('drops the unambiguous case-insensitive match', () => {
    expect(withoutRelpath(sample().index, 'edm/2026/song.MP3').count).toBe(3);
  });

  it('leaves the index alone for unknown or ambiguous relpaths', () => {
    const { index } = sample();
    expect(withoutRelpath(index, 'nope.mp3')).toBe(index);
    expect(withoutRelpath(index, 'EDM/2026/A.MP3')).toBe(index);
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
