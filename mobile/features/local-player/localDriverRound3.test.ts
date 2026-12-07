/**
 * Round-3 review regressions (second GPT-6.2 pass): server identity on local
 * queues, restore waiting for the native controller, delayed native errors and
 * stale progress events.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent } from '@rntp/player';
import {
  CONNECTION_FAILED_MESSAGE, FOREIGN_QUEUE_MESSAGE, enforceQueueServer, handleLocalEvent, localNext, localPlay, persistPosition,
  restoreLocal, startLocal,
} from './localDriver';
import { createConnectingRntp, createHarness, deliverAll, tracks } from './testHarness';
import type { Harness, HarnessOptions } from './testHarness';
import { waitForNativeReady } from './nativeReady';
import { ACTIVE_PLAY_FILE, QUEUE_FILE, parseCheckpoint, parsePlayer } from './persistence';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

const handle = (h: Harness) => (e: BackgroundEvent): Promise<void> => handleLocalEvent(h.deps, e);
const deliver = (h: Harness): Promise<void> => deliverAll(h.rntp, handle(h));
const state = (h: Harness): ReturnType<Harness['deps']['store']['getState']> => h.deps.store.getState();
const currentTrackId = (h: Harness): number | undefined => state(h).queue.tracks[state(h).queue.index]?.id;
const ev = (e: Record<string, unknown>): BackgroundEvent => e as unknown as BackgroundEvent;
const sourceError = ev({ type: 'event.playback-error', code: 'source', message: 'x' });

async function started(ids: number[] = [1, 2, 3, 4], opts: HarnessOptions = {}): Promise<Harness> {
  const h = createHarness(opts);
  await startLocal(h.deps, { tracks: tracks(...ids), startTrackId: ids[0] ?? null, shuffle: false, context: { type: 'playlist', playlist_id: 9 } });
  await deliver(h);
  return h;
}

describe('server identity on local queues', () => {
  it('persists the server a local queue was built for', async () => {
    const h = await started();
    expect(state(h).queueServerId).toBe('pi-1');
    expect(parsePlayer(h.files.data.get(QUEUE_FILE) ?? null)?.serverId).toBe('pi-1');
  });

  it('a play is stamped with the queue server, not whatever server is known when it starts', async () => {
    const h = await started();
    h.server.id = null; // e.g. a headless runtime before the prefs hydrated
    h.clock.now += 30_000;
    h.rntp.finishTrack();
    await deliver(h);
    expect(state(h).session.recorder.active).toMatchObject({ trackId: 2, serverId: 'pi-1' });
  });

  it('after a server switch the queue stops: no new play, the finished one keeps its server, a message shows', async () => {
    const h = await started();
    h.clock.now += 30_000;
    h.server.id = 'pi-2';
    h.rntp.finishTrack(); // native moves to track 2
    await deliver(h);
    expect(state(h).error).toBe(FOREIGN_QUEUE_MESSAGE);
    expect(state(h).queue.tracks).toEqual([]);
    expect(state(h).session.recorder.active).toBeNull();
    expect(h.rntp.playing).toBe(false);
    expect(h.enqueue.mock.calls.map((c) => c[3])).toEqual([{ id: 'play-1', serverId: 'pi-1' }]);
  });

  it('enforceQueueServer drops a queue the moment the known server changes', async () => {
    const h = await started();
    h.server.id = 'pi-2';
    expect(enforceQueueServer(h.deps)).toBe(true);
    expect(state(h).error).toBe(FOREIGN_QUEUE_MESSAGE);
    localPlay(h.deps);
    expect(h.rntp.playing).toBe(false);
  });

  it('relaunch under another server: the queue is not loaded, the crashed play goes out under its own server', async () => {
    const h = await started();
    persistPosition(h.deps);
    const relaunched = createHarness({ files: h.files });
    relaunched.server.id = 'pi-2';
    await restoreLocal(relaunched.deps);
    expect(relaunched.rntp.calls).not.toContain('setMediaItems');
    expect(state(relaunched).error).toBe(FOREIGN_QUEUE_MESSAGE);
    expect(state(relaunched).queue.tracks).toEqual([]);
    expect(parseCheckpoint(relaunched.files.data.get(ACTIVE_PLAY_FILE) ?? null).completed).toEqual([
      expect.objectContaining({ id: 'play-1', serverId: 'pi-1', endReason: 'interrupted' }),
    ]);
  });

  it('a queue file from before server ids adopts the known server', async () => {
    const h = await started();
    persistPosition(h.deps);
    const raw = JSON.parse(h.files.data.get(QUEUE_FILE) ?? '{}') as Record<string, unknown>;
    delete raw.serverId;
    h.files.data.set(QUEUE_FILE, JSON.stringify(raw));
    const relaunched = createHarness({ files: h.files });
    await restoreLocal(relaunched.deps);
    expect(state(relaunched).queueServerId).toBe('pi-1');
    expect(currentTrackId(relaunched)).toBe(1);
  });
});

describe('restore waits for the native controller', () => {
  it('waitForNativeReady resolves once getters stop reporting startup defaults', async () => {
    const native = createConnectingRntp();
    native.inner.queue = [{ mediaId: 'L|1|0|1', url: 'x' }];
    let ticks = 0;
    const ready = waitForNativeReady(native, { timeoutMs: 5_000, intervalMs: 10, sleep: async () => { ticks += 1; if (ticks === 3) native.connect(); } });
    expect(await ready).toBe(true);
    expect(ticks).toBe(3);
  });

  it('an empty connected player counts as ready (duration TIME_UNSET, not the 0 default)', async () => {
    const native = createConnectingRntp();
    native.connect();
    expect(await waitForNativeReady(native, { timeoutMs: 5_000, intervalMs: 10, sleep: async () => undefined })).toBe(true);
  });

  it('gives up after the timeout', async () => {
    const native = createConnectingRntp();
    let clock = 0;
    const result = await waitForNativeReady(native, { timeoutMs: 100, intervalMs: 10, sleep: async (ms: number) => { clock += ms; }, now: () => clock });
    expect(result).toBe(false);
  });

  it('a surviving native queue is adopted even though the getters reported defaults at first', async () => {
    const h = await started();
    persistPosition(h.deps);
    const native = createConnectingRntp(h.rntp);
    const revived = createHarness({ files: h.files, rntp: h.rntp, idPrefix: 'rev' });
    revived.deps.rntp = native;
    revived.deps.nativeReady = async () => {
      await waitForNativeReady(native, { timeoutMs: 5_000, intervalMs: 1, sleep: async () => { native.connect(); } });
    };
    await restoreLocal(revived.deps);
    expect(h.rntp.calls.filter((c) => c === 'setMediaItems')).toHaveLength(1); // only the original load
    expect(h.rntp.playing).toBe(true);
    expect(state(revived).session.recorder.active?.id).toBe('play-1');
  });
});

describe('delayed native errors', () => {
  it('a late error while the next item plays fine changes nothing', async () => {
    const h = await started();
    h.rntp.finishTrack(); // track 2 plays
    await deliver(h);
    await handleLocalEvent(h.deps, sourceError); // late, for track 1
    expect(currentTrackId(h)).toBe(2);
    expect(h.deps.dropLocalFile).not.toHaveBeenCalled();
    expect(h.rntp.playing).toBe(true);
  });

  it('an error the native player confirms (idle on the current item) is recovered', async () => {
    const h = await started();
    h.rntp.fail();
    await deliver(h);
    expect(h.deps.dropLocalFile).toHaveBeenCalledWith('2026/t1.mp3');
    expect(currentTrackId(h)).toBe(2);
  });

  it('controller-connection-failed never skips or evicts', async () => {
    const h = await started();
    h.rntp.playing = false;
    h.rntp.state = 'idle';
    await handleLocalEvent(h.deps, ev({ type: 'event.playback-error', code: 'controller-connection-failed', message: 'timed out' }));
    expect(currentTrackId(h)).toBe(1);
    expect(h.deps.dropLocalFile).not.toHaveBeenCalled();
    expect(state(h).error).toBe(CONNECTION_FAILED_MESSAGE);
  });
});

describe('progress events', () => {
  it('a progress event for another item does not move the active play', async () => {
    const h = await started();
    h.clock.now += 10_000;
    await handleLocalEvent(h.deps, ev({ type: 'event.playback-progress-updated', mediaId: 'L|1|0|1', position: 10, duration: 200, timestamp: 0 }));
    expect(state(h).session.recorder.active?.positionMs).toBe(10_000);
    await handleLocalEvent(h.deps, ev({ type: 'event.playback-progress-updated', mediaId: 'L|0|5|99', position: 150, duration: 200, timestamp: 0 }));
    expect(state(h).session.recorder.active?.positionMs).toBe(10_000);
    await localNext(h.deps);
  });
});
