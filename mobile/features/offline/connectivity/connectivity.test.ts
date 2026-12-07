import { describe, expect, it, vi } from 'vitest';
import {
  CONFIRM_DELAY_MS,
  INITIAL_CONNECTIVITY,
  OFFLINE_PROBE_MS,
  ONLINE_PROBE_MS,
  applyProbe,
  isApiReachable,
  isRemoteControlReady,
  nextProbeDelayMs,
  parseHealth,
  parsePrefs,
  type ConnectivityState,
} from './connectivity';
import { reachableTarget } from './serverTarget';
import { PREFS_KEY, createConnectivityStore, type KeyValueStore } from './connectivityStore';

const OK = { ok: true, serverId: 'srv-1' } as const;
const FAIL = { ok: false, error: 'timeout' } as const;
const online: ConnectivityState = applyProbe(INITIAL_CONNECTIVITY, OK, 1);
const drainId = (s: ConnectivityState): string | null => reachableTarget({ ...s, serverBaseUrl: s.serverBaseUrl ?? 'http://x/api' })?.serverId ?? null;

describe('parseHealth', () => {
  it('a healthy body without server_id is reachable but not drainable', () => {
    expect(parseHealth({ status: 'healthy', server_id: null })).toEqual({ ok: true, serverId: null });
    expect(parseHealth({ status: 'healthy', server_id: '' })).toEqual({ ok: true, serverId: null });
    const next = applyProbe(INITIAL_CONNECTIVITY, { ok: true, serverId: null }, 1);
    expect(isApiReachable(next)).toBe(true);
    expect(drainId(next)).toBeNull();
  });

  it('accepts healthy/ok with a server_id', () => {
    expect(parseHealth({ status: 'healthy', server_id: 'abc' })).toEqual({ ok: true, serverId: 'abc' });
    expect(parseHealth({ status: 'ok', server_id: 'abc' })).toEqual({ ok: true, serverId: 'abc' });
  });

  it('rejects unhealthy bodies and non-JSON shapes', () => {
    expect(parseHealth({ status: 'unhealthy', error: 'db' }).ok).toBe(false);
    expect(parseHealth('<html>captive portal</html>').ok).toBe(false);
    expect(parseHealth(null).ok).toBe(false);
  });
});

describe('applyProbe hysteresis', () => {
  it('goes online after one success and records the server id', () => {
    expect(isApiReachable(online)).toBe(true);
    expect(online.knownServerId).toBe('srv-1');
    expect(drainId(online)).toBe('srv-1');
  });

  it('stays online after one failure, goes offline after two', () => {
    const one = applyProbe(online, FAIL, 2);
    expect(isApiReachable(one)).toBe(true);
    expect(one.lastError).toBe('timeout');
    const two = applyProbe(one, FAIL, 3);
    expect(isApiReachable(two)).toBe(false);
    expect(drainId(two)).toBeNull();
    expect(two.knownServerId).toBe('srv-1');
  });

  it('a success between failures resets the count', () => {
    const s = applyProbe(applyProbe(applyProbe(online, FAIL, 2), OK, 3), FAIL, 4);
    expect(isApiReachable(s)).toBe(true);
    expect(s.consecutiveFailures).toBe(1);
  });

  it('a new server id replaces the known one', () => {
    expect(applyProbe(online, { ok: true, serverId: 'srv-2' }, 5).knownServerId).toBe('srv-2');
  });
});

describe('manual offline + remote control', () => {
  it('manual Offline mode forces apiReachable and remoteControlReady false', () => {
    const forced = { ...online, manualOffline: true, wsStatus: 'connected' as const };
    expect(isApiReachable(forced)).toBe(false);
    expect(drainId(forced)).toBeNull();
    expect(isRemoteControlReady(forced)).toBe(false);
    expect(isRemoteControlReady({ ...forced, manualOffline: false })).toBe(true);
    expect(isRemoteControlReady({ ...online, wsStatus: 'connecting' })).toBe(false);
  });

  it('an old server without a server_id never takes playback back', () => {
    const old = { ...online, wsStatus: 'connected' as const, serverId: null };
    expect(isRemoteControlReady(old)).toBe(false);
  });

});

describe('nextProbeDelayMs', () => {
  it('confirms a first failure quickly, then settles; none in Offline mode', () => {
    expect(nextProbeDelayMs(online)).toBe(ONLINE_PROBE_MS);
    expect(nextProbeDelayMs(applyProbe(online, FAIL, 2))).toBe(CONFIRM_DELAY_MS);
    expect(nextProbeDelayMs(applyProbe(applyProbe(online, FAIL, 2), FAIL, 3))).toBe(OFFLINE_PROBE_MS);
    expect(nextProbeDelayMs({ ...online, manualOffline: true })).toBeNull();
  });
});

describe('prefs', () => {
  it('parsePrefs tolerates junk', () => {
    expect(parsePrefs({ manualOffline: 'yes', knownServerId: 3 })).toEqual({ manualOffline: false, knownServerId: null });
  });
});

const memoryKv = (initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } => {
  const data = { ...initial };
  return {
    data,
    getItem: vi.fn(async (k: string) => data[k] ?? null),
    setItem: vi.fn(async (k: string, v: string) => {
      data[k] = v;
    }),
  };
};

describe('connectivity store', () => {
  it('hydrates the toggle and known server id', async () => {
    const kv = memoryKv({ [PREFS_KEY]: JSON.stringify({ manualOffline: true, knownServerId: 'old' }) });
    const store = createConnectivityStore(kv);
    await store.getState().hydrate();
    expect(store.getState().manualOffline).toBe(true);
    expect(store.getState().knownServerId).toBe('old');
  });

  it('persists the toggle and a newly seen server id', async () => {
    const kv = memoryKv();
    const store = createConnectivityStore(kv);
    store.getState().setManualOffline(true);
    store.getState().recordProbe(OK, 1);
    await Promise.resolve();
    expect(JSON.parse(kv.data[PREFS_KEY] ?? '{}')).toEqual({ manualOffline: true, knownServerId: 'srv-1' });
  });

  it('a probe that lands before hydrate keeps its server id', async () => {
    const kv = memoryKv({ [PREFS_KEY]: JSON.stringify({ manualOffline: false, knownServerId: 'old' }) });
    const store = createConnectivityStore(kv);
    store.getState().recordProbe(OK, 1);
    await store.getState().hydrate();
    expect(store.getState().knownServerId).toBe('srv-1');
  });
});
