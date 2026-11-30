import { describe, expect, it } from 'vitest';
import { resolvePlaybackSource } from './resolver';
import type { ResolverDeps } from './resolver';

const deps = (overrides: Partial<ResolverDeps> = {}): ResolverDeps => ({
  lookupLocal: (relpath) => (relpath === 'EDM/x.mp3' ? 'content://x' : null),
  streamUrl: (id) => `http://pi/api/tracks/${id}/stream`,
  ...overrides,
});

describe('resolvePlaybackSource', () => {
  it('prefers the indexed on-device file', () => {
    expect(resolvePlaybackSource({ id: 1, library_relpath: 'EDM/x.mp3' }, deps())).toEqual({
      kind: 'local', url: 'content://x', relpath: 'EDM/x.mp3',
    });
  });

  it('streams when the relpath is not indexed, missing or null', () => {
    const stream = { kind: 'stream', url: 'http://pi/api/tracks/2/stream', relpath: null };
    expect(resolvePlaybackSource({ id: 2, library_relpath: 'EDM/y.mp3' }, deps())).toEqual(stream);
    expect(resolvePlaybackSource({ id: 2, library_relpath: null }, deps())).toEqual(stream);
    expect(resolvePlaybackSource({ id: 2 }, deps())).toEqual(stream);
  });

  it('streams when the e2e seam forces it, even for an indexed file', () => {
    const forced = resolvePlaybackSource({ id: 1, library_relpath: 'EDM/x.mp3' }, deps({ forceStream: () => true }));
    expect(forced.kind).toBe('stream');
  });
});
