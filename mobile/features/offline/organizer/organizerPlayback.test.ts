import { describe, expect, it } from 'vitest';
import { mergeTrackMeta, unassignedPool } from './organizerPlayback';
import { prepareSessionRows, preparedSessionRows } from './prepareSessionRows';
import { EMPTY_ORGANIZER_INDEX, type SessionMeta } from './sessionSnapshot';
import { session } from './fixtures';

const tracks = {
  '1': { id: 1, title: 'One', artist: 'A', libraryRelpath: 'EDM/1.mp3' },
  '2': { id: 2, title: 'Two', artist: null, libraryRelpath: null },
};

describe('unassignedPool', () => {
  it('online: every unassigned track, placeholder title when no metadata', () => {
    expect(unassignedPool(session(), tracks, null).map((t) => [t.id, t.title])).toEqual([[1, 'One'], [2, 'Two'], [3, 'Track #3']]);
  });

  it('offline: on-device tracks only, carrying the relpath', () => {
    const pool = unassignedPool(session(), tracks, (r) => r === 'EDM/1.mp3');
    expect(pool).toEqual([{ id: 1, title: 'One', artist: 'A', library_relpath: 'EDM/1.mp3' }]);
  });

  it('mergeTrackMeta prefers fresh lookup rows', () => {
    const merged = mergeTrackMeta(tracks, [{ id: 2, title: 'Two v2', artist: 'B', library_relpath: 'EDM/2.mp3' }]);
    expect(merged['2']).toEqual({ id: 2, title: 'Two v2', artist: 'B', libraryRelpath: 'EDM/2.mp3' });
    expect(merged['1']).toBe(tracks['1']);
  });
});

const meta = (id: string, name: string, status: SessionMeta['status'] = 'active'): SessionMeta => ({
  sessionId: id, playlistId: 7, playlistName: name, name: null, status, serverId: 'srv', fetchedAt: 1, relpaths: [],
});

describe('session rows', () => {
  it('prepared rows sort by playlist name', () => {
    const index = { ...EMPTY_ORGANIZER_INDEX, meta: { b: meta('b', 'Zed'), a: meta('a', 'Alpha') } };
    expect(preparedSessionRows(index).map((r) => r.sessionId)).toEqual(['a', 'b']);
  });

  it('prepare rows: active first, then prepared-but-parked; default selection marks the newest', () => {
    const list = [{ id: 'n', playlist_id: 1, playlist_name: 'New', name: 'x', last_opened_at: null, bucket_count: 0, assigned_count: 0 }];
    const index = { ...EMPTY_ORGANIZER_INDEX, meta: { p: meta('p', 'Parked', 'parked') } };
    const rows = prepareSessionRows(list, index, { p: 'boom' });
    expect(rows.map((r) => [r.sessionId, r.selected, r.error])).toEqual([['n', true, null], ['p', false, 'boom']]);
  });
});
