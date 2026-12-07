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

  it('remote control is ready only with the WebSocket connected, a validated server and not forced offline', () => {
    const store = fakeStore();
    const port = connectivityPort(store);
    expect(port.isRemoteControlReady()).toBe(false);
    store.setState({ wsStatus: 'connected' });
    expect(port.isRemoteControlReady()).toBe(false);
    store.setState({ serverId: 'srv-1' });
    expect(port.isRemoteControlReady()).toBe(true);
    store.setState({ manualOffline: true });
    expect(port.isRemoteControlReady()).toBe(false);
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
  it('forwards to the outbox (with the stable id and server identity) and resolves void', async () => {
    const enqueue = vi.fn(async () => ({ id: 'e1' }));
    const opts = { id: 'play-1', serverId: 'pi-1' };
    await expect(outboxEnqueue(enqueue)('play.record', { a: 1 }, ['play:play-1'], opts)).resolves.toBeUndefined();
    expect(enqueue).toHaveBeenCalledWith('play.record', { a: 1 }, ['play:play-1'], opts);
  });

  it('passes an append rejection through (the caller keeps the play)', async () => {
    const enqueue = vi.fn(async () => { throw new Error('no server id'); });
    await expect(outboxEnqueue(enqueue)('play.record', {}, ['play:x'])).rejects.toThrow('no server id');
  });
});
