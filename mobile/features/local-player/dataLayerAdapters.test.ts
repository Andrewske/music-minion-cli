import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { connectivityPort, outboxEnqueue, preparedPlaylistsPort, snapshotTrackToTrack } from './dataLayerAdapters';
import { INITIAL_CONNECTIVITY } from '../offline/connectivity/connectivity';
import type { ConnectivityStore } from '../offline/connectivity/connectivityStore';

const fakeStore = () =>
  createStore<ConnectivityStore>(() => ({ ...INITIAL_CONNECTIVITY } as unknown as ConnectivityStore));

describe('connectivityPort', () => {
  it('reports reachability and notifies only on changes', () => {
    const store = fakeStore();
    const port = connectivityPort(store);
    const seen: boolean[] = [];
    port.subscribe((r) => seen.push(r));
    expect(port.isApiReachable()).toBe(false);
    store.setState({ probeReachable: true });
    store.setState({ lastProbeAt: 5 });
    store.setState({ manualOffline: true });
    expect(seen).toEqual([true, false]);
  });
});

describe('preparedPlaylistsPort', () => {
  it('maps a stored snapshot to tracks and rejects other files', async () => {
    const snapshot = {
      playlistId: 7,
      tracks: [{ id: 1, title: 'A', artist: null, duration: 200, libraryRelpath: '2026/a.mp3' }],
    };
    const port = preparedPlaylistsPort(async (name) => (name === 'playlist-7.json' ? snapshot : null));
    expect(await port.getPreparedPlaylist(7)).toEqual({
      id: 7,
      tracks: [{ id: 1, title: 'A', duration: 200, library_relpath: '2026/a.mp3' }],
    });
    expect(await port.getPreparedPlaylist(8)).toBeNull();
  });

  it('treats a read failure as not prepared', async () => {
    const port = preparedPlaylistsPort(async () => { throw new Error('io'); });
    expect(await port.getPreparedPlaylist(1)).toBeNull();
  });
});

describe('snapshotTrackToTrack', () => {
  it('omits missing optional fields', () => {
    expect(snapshotTrackToTrack({ id: 2, title: 'B', artist: 'X', libraryRelpath: null })).toEqual({
      id: 2, title: 'B', artist: 'X', library_relpath: null,
    });
  });
});

describe('outboxEnqueue', () => {
  it('forwards to the outbox and resolves void', async () => {
    const enqueue = vi.fn(async () => ({ id: 'e1' }));
    await expect(outboxEnqueue(enqueue)('play.record', { a: 1 }, ['play'])).resolves.toBeUndefined();
    expect(enqueue).toHaveBeenCalledWith('play.record', { a: 1 }, ['play']);
  });
});
