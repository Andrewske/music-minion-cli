import { describe, expect, it } from 'vitest';
import { summarizeShare } from './ShareExportButton';
import type { ShareExportResult } from '../../api/playlists';

const base: ShareExportResult = {
  playlist_id: 1,
  folder: '/share',
  playlists: [
    { name: 'Ours', path: '/share/Ours.m3u8', tracks: 4 },
    { name: 'Chill', path: '/share/Chill.m3u8', tracks: 2 },
  ],
  copied: 3,
  missing: [],
  orphans: [],
  skipped: [],
};

describe('summarizeShare', () => {
  it('reports copies and playlists in green when clean', () => {
    const s = summarizeShare(base);
    expect(s.text).toBe('Shared · 3 new · 2 playlists');
    expect(s.tone).toBe('text-green-400');
    expect(s.title).toContain('Chill: 2');
  });

  it('warns about missing files and mentions orphans', () => {
    const s = summarizeShare({ ...base, missing: ['/lib/x.mp3'], orphans: ['old.mp3'] });
    expect(s.text).toBe('Shared · 3 new · 2 playlists · 1 missing');
    expect(s.tone).toBe('text-yellow-400');
    expect(s.title).toContain('missing: /lib/x.mp3');
    expect(s.title).toContain('1 files no longer in any playlist');
  });
});
