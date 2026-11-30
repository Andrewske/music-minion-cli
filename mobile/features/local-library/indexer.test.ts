import { describe, expect, it } from 'vitest';
import { isIndexableAudioFile, shouldSkipDirectory, walkLibrary } from './indexer';
import type { ListedChild } from './indexer';

const BASE = 'content://com.android.externalstorage.documents/tree/primary%3AMusic';
const ROOT = `${BASE}/`;
const node = (path: string, isDirectory = false): ListedChild => ({
  uri: `${BASE}/document/${encodeURIComponent(`primary:Music/${path}`)}${isDirectory ? '/' : ''}`,
  isDirectory,
});

/** Fake Directory API: children keyed by the listed directory's URI. */
function fakeTree(): Record<string, ListedChild[]> {
  return {
    [ROOT]: [node('EDM', true), node('_Serato_', true), node('.stversions', true), node('.stfolder', true), node('cover.jpg')],
    [node('EDM', true).uri]: [node('EDM/2026', true), node('EDM/a.mp3'), node('EDM/notes.txt')],
    [node('EDM/2026', true).uri]: [
      node('EDM/2026/b.M4A'), node('EDM/2026/c.aiff'), node('EDM/2026/d.flac'), node('EDM/2026/e.opus'),
      node('EDM/2026/f.sync-conflict-20261101-120000-ABCDEFG.mp3'), node('EDM/2026/.hidden.mp3'),
      { uri: 'content://com.android.providers.media.documents/document/audio%3A1', isDirectory: false },
    ],
    [node('_Serato_', true).uri]: [node('_Serato_/x.mp3')],
  };
}

describe('filters', () => {
  it('skips Serato, Syncthing and conflict folders', () => {
    expect(shouldSkipDirectory('_Serato_')).toBe(true);
    expect(shouldSkipDirectory('_Serato_Backup')).toBe(true);
    expect(shouldSkipDirectory('.stversions')).toBe(true);
    expect(shouldSkipDirectory('.stfolder')).toBe(true);
    expect(shouldSkipDirectory('Jan 26.sync-conflict-20260101-000000-AAAAAAA')).toBe(true);
    expect(shouldSkipDirectory('Jan 26')).toBe(false);
  });

  it('keeps audio extensions case-insensitively and drops everything else', () => {
    for (const name of ['a.mp3', 'a.M4A', 'a.aac', 'a.flac', 'a.wav', 'a.aif', 'a.AIFF', 'a.ogg', 'a.opus']) {
      expect(isIndexableAudioFile(name)).toBe(true);
    }
    for (const name of ['a.jpg', 'a.txt', 'mp3', '.mp3', 'a.sync-conflict-1.mp3', 'a.mp3.part']) {
      expect(isIndexableAudioFile(name)).toBe(false);
    }
  });
});

describe('walkLibrary', () => {
  it('walks recursively, applying filters, keeping original URIs', async () => {
    const tree = fakeTree();
    const listed: string[] = [];
    const { entries, unmapped } = await walkLibrary(ROOT, (uri) => {
      listed.push(uri);
      return tree[uri] ?? [];
    });
    expect(entries.map((e) => e.relpath).sort()).toEqual([
      'EDM/2026/b.M4A', 'EDM/2026/c.aiff', 'EDM/2026/d.flac', 'EDM/2026/e.opus', 'EDM/a.mp3',
    ]);
    expect(entries.find((e) => e.relpath === 'EDM/a.mp3')?.uri).toBe(node('EDM/a.mp3').uri);
    expect(unmapped).toBe(1);
    expect(listed).not.toContain(node('_Serato_', true).uri);
    expect(listed).toHaveLength(3);
  });

  it('propagates lister errors (revoked grant)', async () => {
    await expect(walkLibrary(ROOT, () => { throw new Error('Permission denied'); })).rejects.toThrow('Permission denied');
  });
});
