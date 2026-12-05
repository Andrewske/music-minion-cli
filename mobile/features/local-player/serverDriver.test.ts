import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlayerStore } from '@music-minion/shared';
import type { PlayerStore, SyncStatePayload } from '@music-minion/shared';
import { ALL_CHANGES, OWNER_CHANGES, diffServer, syncServer } from './serverDriver';
import type { ServerDriverDeps } from './serverDriver';
import { track, tracks } from './testHarness';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

const makeServer = (): ReturnType<typeof createPlayerStore> =>
  createPlayerStore({
    storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    apiBase: 'http://pi/api',
    getDeviceName: () => 'phone',
    generateDeviceId: () => 'phone-1',
  });

/** Wire the driver like usePlaybackEngine does. */
function drive(owner: { value: 'server' | 'local' }) {
  const calls: string[] = [];
  const rntp = {
    setMediaItem: (i: { mediaId?: string }) => calls.push(`load:${i.mediaId}`),
    seekTo: (s: number) => calls.push(`seek:${Math.round(s)}`),
    play: () => calls.push('play'),
    pause: () => calls.push('pause'),
    setVolume: (v: number) => calls.push(`volume:${v}`),
  };
  const deps: ServerDriverDeps = {
    rntp, resolveUrl: (t) => `http://pi/${t.id}`, artworkUrl: (id) => `http://pi/art/${id}`,
    resetRetry: () => undefined, serverDrives: () => owner.value === 'server',
  };
  const server = makeServer();
  let loaded: number | null = null;
  const run = (s: PlayerStore, changes: typeof ALL_CHANGES): void => { loaded = syncServer(deps, s, changes, loaded); };
  run(server.getState(), ALL_CHANGES);
  server.subscribe((next, prev) => run(next, diffServer(prev, next)));
  const ownerSwitch = (to: 'server' | 'local', alreadyLoaded: number | null = null): void => {
    owner.value = to;
    if (to === 'server') { loaded = alreadyLoaded; run(server.getState(), OWNER_CHANGES); }
  };
  return { server, calls, ownerSwitch };
}

const fullSync = (over: Partial<SyncStatePayload> = {}): SyncStatePayload => ({
  currentTrack: track(5), queue: tracks(5, 6, 7), queueIndex: 0, trackStartedAt: Date.now(), positionMs: 0,
  isPlaying: true, activeDeviceId: 'phone-1', shuffleEnabled: false, serverTime: Date.now(), queueVersion: 1, stateSeq: 1,
  ...over,
});

describe('server driver (today’s behaviour)', () => {
  it('loads the server track when this device is active and plays it', () => {
    const { server, calls } = drive({ value: 'server' });
    server.getState().syncState(fullSync());
    expect(calls).toContain('load:5');
    expect(calls).toContain('play');
  });

  it('pauses when another device takes over', () => {
    const { server, calls } = drive({ value: 'server' });
    server.getState().syncState(fullSync());
    calls.length = 0;
    server.getState().syncState(fullSync({ activeDeviceId: 'laptop', stateSeq: 2 }));
    expect(calls).toContain('pause');
  });
});

describe('fencing while local owns playback', () => {
  const owner = { value: 'local' as 'server' | 'local' };
  let d: ReturnType<typeof drive>;
  beforeEach(() => {
    owner.value = 'local';
    d = drive(owner);
    d.calls.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sync:full never touches RNTP', () => {
    d.server.getState().syncState(fullSync());
    expect(d.calls).toEqual([]);
    expect(d.server.getState().currentTrack?.id).toBe(5); // the store still tracks the server
  });

  it('a device broadcast handing playback elsewhere does not pause local audio', () => {
    d.server.getState().syncState(fullSync());
    d.server.getState().syncState(fullSync({ activeDeviceId: 'laptop', stateSeq: 2 }));
    d.server.getState().syncDevices([{ id: 'laptop', name: 'Laptop' } as never]);
    expect(d.calls).toEqual([]);
  });

  it('a late POST failure rolling back the store does not reload RNTP', async () => {
    d.server.getState().syncState(fullSync());
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    await d.server.getState().next(); // optimistic advance, then rollback
    await d.server.getState().pause();
    expect(d.calls).toEqual([]);
  });

  it('a late queue fetch landing does not touch RNTP', () => {
    d.server.getState().syncState(fullSync());
    d.server.getState().set({ queue: tracks(5, 6, 7, 8, 9), queueVersion: 2 });
    expect(d.calls).toEqual([]);
  });

  it('volume still applies (it is the user’s setting, not the server’s)', () => {
    d.server.getState().setVolume(0.5);
    expect(d.calls).toEqual(['volume:0.5']);
  });

  it('after handback the native item counts as loaded: no restart', () => {
    d.server.getState().syncState(fullSync());
    d.ownerSwitch('server', 5);
    expect(d.calls.filter((c) => c.startsWith('load'))).toEqual([]);
    expect(d.calls).toContain('play');
  });

  it('owner back to the server without a handback item reloads the server track', () => {
    d.server.getState().syncState(fullSync());
    d.ownerSwitch('server');
    expect(d.calls).toContain('load:5');
  });
});
