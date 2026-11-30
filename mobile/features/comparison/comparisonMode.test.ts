import { describe, expect, it } from 'vitest';
import { EMPTY_INDEX } from '../offline/snapshots/snapshots';
import type { SnapshotIndex } from '../offline/snapshots/snapshots';
import { formatSnapshotAge, offlinePickerPlaylists, offlinePickerSubtitle, selectComparisonView } from './comparisonMode';

describe('selectComparisonView', () => {
  const base = { apiReachable: true, offlineSessionActive: false, onlineSessionActive: false };

  it('follows reachability while picking', () => {
    expect(selectComparisonView(base)).toBe('online');
    expect(selectComparisonView({ ...base, apiReachable: false })).toBe('offline-picker');
  });

  it('keeps an offline session local after reconnect', () => {
    expect(selectComparisonView({ ...base, offlineSessionActive: true })).toBe('offline-session');
  });

  it('keeps an online session on screen when the API drops', () => {
    expect(selectComparisonView({ ...base, apiReachable: false, onlineSessionActive: true })).toBe('online');
  });
});

describe('offline picker', () => {
  const index: SnapshotIndex = {
    ...EMPTY_INDEX,
    selection: [7],
    meta: { '7': { playlistId: 7, name: 'NYE 26', serverId: 'pi', fetchedAt: 0, relpaths: ['a.opus', 'b.opus', null] } },
  };

  it('lists prepared playlists with on-device counts', () => {
    const rows = offlinePickerPlaylists(index, (r) => (r === 'a.opus' ? 'content://a' : null));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 7, name: 'NYE 26', track_count: 3, onDevice: 1, type: 'manual' });
    expect(offlinePickerSubtitle(rows[0], 3 * 3_600_000)).toBe('1 of 3 on device · prepared 3h ago');
  });

  it('formats snapshot age', () => {
    expect(formatSnapshotAge(0, 30_000)).toBe('just now');
    expect(formatSnapshotAge(0, 5 * 60_000)).toBe('5m ago');
    expect(formatSnapshotAge(0, 2 * 86_400_000)).toBe('2d ago');
  });
});
