import { describe, expect, it } from 'vitest';
import {
  EMPTY_ORGANIZER_INDEX,
  SESSION_SNAPSHOT_SCHEMA_VERSION,
  chunk,
  parseOrganizerIndex,
  parsePreparedSession,
  parseSession,
  pruneUnselectedSessions,
  sessionFile,
  sessionMetaOf,
  sessionTrackIdSet,
  toggleSessionSelection,
  trackFromLookup,
  type PreparedSession,
} from './sessionSnapshot';
import { bucket, session } from './fixtures';

const prepared = (): PreparedSession => ({
  schemaVersion: SESSION_SNAPSHOT_SCHEMA_VERSION,
  sessionId: 's1',
  playlistId: 7,
  playlistName: 'NYE',
  serverId: 'srv',
  fetchedAt: 1000,
  session: session(),
  tracks: { '1': { id: 1, title: 'One', artist: 'A', libraryRelpath: 'EDM/2026/one.mp3' } },
});

describe('parseSession', () => {
  it('accepts the wire shape and fills optional bucket fields', () => {
    const wire = { ...session(), buckets: [{ id: 'a', name: 'A', track_ids: [1], position: 2 }] };
    const parsed = parseSession(wire);
    expect(parsed?.buckets[0]).toEqual({ ...bucket('a', [1]), name: 'A', position: 2, linked_playlist_name: null });
  });

  it('rejects bad shapes', () => {
    expect(parseSession(null)).toBeNull();
    expect(parseSession({ ...session(), status: 'weird' })).toBeNull();
    expect(parseSession({ ...session(), unassigned_track_ids: ['1'] })).toBeNull();
    expect(parseSession({ ...session(), buckets: [{ id: 'a' }] })).toBeNull();
  });
});

describe('parsePreparedSession', () => {
  it('round-trips through JSON', () => {
    const p = prepared();
    expect(parsePreparedSession(JSON.parse(JSON.stringify(p)), 's1')).toEqual(p);
  });

  it('rejects another schema, another session id, or bad tracks', () => {
    expect(parsePreparedSession({ ...prepared(), schemaVersion: 99 }, 's1')).toBeNull();
    expect(parsePreparedSession(prepared(), 's2')).toBeNull();
    expect(parsePreparedSession({ ...prepared(), session: session({ id: 'x' }) }, 's1')).toBeNull();
    expect(parsePreparedSession({ ...prepared(), tracks: { '1': { id: 'x' } } }, 's1')).toBeNull();
    expect(parsePreparedSession({ ...prepared(), serverId: undefined }, 's1')).toBeNull();
  });
});

describe('index + helpers', () => {
  it('parseOrganizerIndex falls back to empty on junk', () => {
    expect(parseOrganizerIndex(null)).toEqual(EMPTY_ORGANIZER_INDEX);
    expect(parseOrganizerIndex({ schemaVersion: 1, selection: ['a', 3], meta: {} }).selection).toEqual(['a']);
  });

  it('sessionFile refuses unsafe ids', () => {
    expect(sessionFile('abc123')).toBe('organizer-session-abc123.json');
    expect(() => sessionFile('../x')).toThrow(/unsafe session id/);
  });

  it('chunk splits into fixed sizes', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 2)).toEqual([]);
  });

  it('sessionTrackIdSet unions unassigned and bucket tracks', () => {
    expect(sessionTrackIdSet(session({ buckets: [bucket('a', [9, 1])] }))).toEqual([1, 2, 3, 9]);
  });

  it('trackFromLookup fills missing title and relpath', () => {
    expect(trackFromLookup({ id: 5, title: null, artist: null })).toEqual({ id: 5, title: 'Track #5', artist: null, libraryRelpath: null });
  });

  it('trackFromLookup keeps the track length so the player can seek', () => {
    expect(trackFromLookup({ id: 5, title: 'A', artist: null, duration: 241.5 })).toMatchObject({ duration: 241.5 });
  });

  it('meta + prune', () => {
    const meta = sessionMetaOf(prepared());
    expect(meta).toMatchObject({ sessionId: 's1', status: 'active', relpaths: ['EDM/2026/one.mp3'] });
    const index = { ...EMPTY_ORGANIZER_INDEX, selection: ['s2'], meta: { s1: meta } };
    expect(pruneUnselectedSessions(index)).toEqual({ index: { ...index, meta: {} }, removed: ['s1'] });
    expect(toggleSessionSelection(['a'], 'a')).toEqual([]);
    expect(toggleSessionSelection(['a'], 'b')).toEqual(['a', 'b']);
  });
});
