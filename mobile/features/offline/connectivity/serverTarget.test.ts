import { describe, expect, it } from 'vitest';
import { INITIAL_CONNECTIVITY, applyProbe, type ConnectivityState } from './connectivity';
import { isServerChangedError, needsResync, reachableTarget, serverChangedError } from './serverTarget';

const probe = (s: ConnectivityState, serverId: string, baseUrl: string, at = 1): ConnectivityState =>
  applyProbe(s, { ok: true, serverId, baseUrl }, at);

describe('server target', () => {
  const onA = probe(INITIAL_CONNECTIVITY, 'A', 'http://a/api');

  it('pairs the validated id with the URL that validated it, only while reachable', () => {
    expect(reachableTarget(onA)).toEqual({ serverId: 'A', baseUrl: 'http://a/api' });
    expect(reachableTarget({ ...onA, manualOffline: true })).toBeNull();
    expect(reachableTarget(applyProbe(INITIAL_CONNECTIVITY, { ok: true, serverId: 'A' }, 1))).toBeNull(); // no URL
    expect(reachableTarget(applyProbe(INITIAL_CONNECTIVITY, { ok: true, serverId: null, baseUrl: 'http://a/api' }, 1))).toBeNull();
  });

  it('resyncs on offline -> online and on a server switch while online, not on a repeat probe', () => {
    expect(needsResync(INITIAL_CONNECTIVITY, onA)).toBe(true);
    expect(needsResync({ ...onA, manualOffline: true }, onA)).toBe(true);
    expect(needsResync(onA, probe(onA, 'A', 'http://a/api', 9))).toBe(false);
    expect(needsResync(onA, probe(onA, 'B', 'http://b/api', 9))).toBe(true);
    expect(needsResync(onA, probe(onA, 'A', 'http://a2/api', 9))).toBe(true);
    expect(needsResync(onA, { ...onA, manualOffline: true })).toBe(false);
  });

  it('server-changed errors are recognizable', () => {
    const err = serverChangedError('refresh', 'A', 'B');
    expect(isServerChangedError(err)).toBe(true);
    expect(err.message).toMatch(/server changed during refresh: fetched from A, validated server is now B/);
    expect(isServerChangedError(new Error('x'))).toBe(false);
  });
});
