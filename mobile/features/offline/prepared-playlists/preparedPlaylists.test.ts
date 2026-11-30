import { describe, expect, it } from 'vitest';
import type { Track } from '@music-minion/shared';
import { INITIAL_CONNECTIVITY } from '../connectivity/connectivity';
import { EMPTY_INDEX, type SnapshotIndex, type SnapshotMeta } from '../snapshots/snapshots';
import {
  buildPlayFromRow, buildPreparedPlay, playableTracks, preparedPlaylistRows, preparedTrackRows, selectHomeView, shuffleTracks,
} from './preparedPlaylists';

const meta = (playlistId: number, name: string, relpaths: (string | null)[]): SnapshotMeta => ({
  playlistId, name, serverId: 'pi', fetchedAt: 1_000, relpaths,
});
const indexOf = (selection: number[] | null, metas: SnapshotMeta[]): SnapshotIndex => ({
  ...EMPTY_INDEX, selection, meta: Object.fromEntries(metas.map((m) => [String(m.playlistId), m])),
});
const lookup = (relpath: string | null): string | null => (relpath?.startsWith('EDM/') ? `file:///${relpath}` : null);
const track = (id: number, relpath: string | null): Track => ({ id, title: `T${id}`, library_relpath: relpath });
const rows = preparedTrackRows([track(1, 'EDM/a.mp3'), track(2, 'Other/b.mp3'), track(3, null), track(4, 'EDM/d.mp3')], lookup);
/** Always picks the last remaining slot: Fisher-Yates becomes a no-op. */
const lastRng = (): number => 0.999;

describe('selectHomeView', () => {
  it('stays online until a probe has answered', () => {
    expect(selectHomeView(INITIAL_CONNECTIVITY)).toBe('online');
  });
  it('goes offline after a failed probe or the manual toggle', () => {
    expect(selectHomeView({ ...INITIAL_CONNECTIVITY, lastProbeAt: 5 })).toBe('offline');
    expect(selectHomeView({ ...INITIAL_CONNECTIVITY, probeReachable: true, manualOffline: true })).toBe('offline');
  });
  it('is online while the API is reachable', () => {
    expect(selectHomeView({ ...INITIAL_CONNECTIVITY, probeReachable: true, lastProbeAt: 5 })).toBe('online');
  });
});

describe('preparedPlaylistRows', () => {
  it('orders by selection, unselected leftovers by name, with on-device counts', () => {
    const index = indexOf([9, 3], [meta(3, 'B', ['EDM/x', 'Rock/y']), meta(9, '2026', ['EDM/z']), meta(5, 'A', []), meta(6, 'Z', [])]);
    const out = preparedPlaylistRows(index, lookup);
    expect(out.map((r) => r.id)).toEqual([9, 3, 5, 6]);
    expect(out[1]).toMatchObject({ name: 'B', track_count: 2, onDevice: 1, fetchedAt: 1_000 });
  });
  it('is empty with nothing prepared', () => {
    expect(preparedPlaylistRows(EMPTY_INDEX, lookup)).toEqual([]);
  });
});

describe('track rows', () => {
  it('marks on-device tracks and filters to them', () => {
    expect(rows.map((r) => r.onDevice)).toEqual([true, false, false, true]);
    expect(playableTracks(rows).map((t) => t.id)).toEqual([1, 4]);
  });
});

describe('shuffleTracks', () => {
  it('is a permutation and leaves the input alone', () => {
    const input = [1, 2, 3, 4, 5];
    const out = shuffleTracks(input, () => 0);
    expect(out).toEqual([2, 3, 4, 5, 1]);
    expect([...out].sort()).toEqual(input);
    expect(input).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('buildPreparedPlay', () => {
  it('plays on-device tracks in order with a playlist context', () => {
    const play = buildPreparedPlay(7, rows, 'inOrder', lastRng);
    expect(play?.tracks.map((t) => t.id)).toEqual([1, 4]);
    expect(play?.startTrack.id).toBe(1);
    expect(play?.context).toEqual({ type: 'playlist', playlist_id: 7, shuffle: false });
  });
  it('shuffles and starts at the first shuffled track', () => {
    const play = buildPreparedPlay(7, rows, 'shuffle', () => 0);
    expect(play?.tracks.map((t) => t.id)).toEqual([4, 1]);
    expect(play?.startTrack.id).toBe(4);
    expect(play?.context.shuffle).toBe(true);
  });
  it('is null when nothing is on device', () => {
    expect(buildPreparedPlay(7, preparedTrackRows([track(2, 'Other/b')], lookup), 'inOrder', lastRng)).toBeNull();
  });
});

describe('buildPlayFromRow', () => {
  it('starts at the tapped on-device track', () => {
    const play = buildPlayFromRow(7, rows, 4);
    expect(play?.startTrack.id).toBe(4);
    expect(play?.tracks.map((t) => t.id)).toEqual([1, 4]);
  });
  it('refuses a greyed-out track', () => {
    expect(buildPlayFromRow(7, rows, 2)).toBeNull();
  });
});
