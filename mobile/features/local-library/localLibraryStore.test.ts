import { describe, expect, it, vi } from 'vitest';
import { AUTO_REINDEX_AFTER_MS, createLocalLibraryStore } from './localLibraryStore';
import type { LocalLibraryDeps } from './localLibraryStore';
import { buildIndex } from './libraryIndex';
import type { LocalIndex } from './libraryIndex';

const BASE = 'content://com.android.externalstorage.documents/tree/primary%3AMusic';
const fileUri = (p: string): string => `${BASE}/document/${encodeURIComponent(`primary:Music/${p}`)}`;

function setup(stored: LocalIndex | null = null, now = 10_000) {
  const saveIndex = vi.fn();
  const list = vi.fn(() => [{ uri: fileUri('a.mp3'), isDirectory: false }]);
  const deps: LocalLibraryDeps = {
    list,
    pickRoot: vi.fn(async () => BASE),
    loadIndex: vi.fn(async () => stored),
    saveIndex,
    now: () => now,
  };
  return { store: createLocalLibraryStore(deps), saveIndex, list };
}

describe('local library store', () => {
  it('pickRoot indexes the picked folder and persists it', async () => {
    const { store, saveIndex } = setup();
    await store.getState().pickRoot();
    expect(store.getState().index?.count).toBe(1);
    expect(store.getState().lookup('a.mp3')).toBe(fileUri('a.mp3'));
    expect(saveIndex).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe('idle');
  });

  it('refreshIfStale re-indexes only an index older than 24h', async () => {
    const fresh = buildIndex(BASE, [], 10_000 - 1000);
    const { store: s1, list: l1 } = setup(fresh);
    await s1.getState().refreshIfStale();
    expect(l1).not.toHaveBeenCalled();

    const old = buildIndex(BASE, [], 10_000 - AUTO_REINDEX_AFTER_MS - 1);
    const { store: s2, list: l2 } = setup(old);
    await s2.getState().refreshIfStale();
    expect(l2).toHaveBeenCalledTimes(1);
    expect(s2.getState().index?.count).toBe(1);
  });

  it('dropRelpath removes a failed file and persists', async () => {
    const { store, saveIndex } = setup(buildIndex(BASE, [{ relpath: 'a.mp3', uri: 'u' }], 9_000));
    await store.getState().hydrate();
    store.getState().dropRelpath('a.mp3');
    expect(store.getState().lookup('a.mp3')).toBeNull();
    expect(saveIndex).toHaveBeenCalledTimes(1);
  });

  it('keeps the old index and reports an error when listing fails', async () => {
    const { store, list } = setup(buildIndex(BASE, [{ relpath: 'a.mp3', uri: 'u' }], 0), AUTO_REINDEX_AFTER_MS + 1);
    list.mockImplementation(() => { throw new Error('revoked'); });
    await store.getState().refreshIfStale();
    expect(store.getState().status).toBe('error');
    expect(store.getState().error).toContain('revoked');
    expect(store.getState().lookup('a.mp3')).toBe('u');
  });
});
