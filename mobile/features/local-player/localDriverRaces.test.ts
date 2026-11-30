/**
 * Regression tests for the GPT-6.2 review of the combined offline build:
 * plays lost before the outbox, stale native events, restore over a surviving
 * native queue, and load time counted as listening.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent } from '@rntp/player';
import { deliverPlays, handleLocalEvent, localNext, persistPosition, restoreLocal, startLocal } from './localDriver';
import { createHarness, deliverAll, tracks } from './testHarness';
import type { Harness, HarnessOptions } from './testHarness';
import { parseItemId } from './mediaIds';
import { ACTIVE_PLAY_FILE, parseCheckpoint } from './persistence';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

const handle = (h: Harness) => (e: BackgroundEvent): Promise<void> => handleLocalEvent(h.deps, e);
const deliver = (h: Harness): Promise<void> => deliverAll(h.rntp, handle(h));
const state = (h: Harness): ReturnType<Harness['deps']['store']['getState']> => h.deps.store.getState();
const nativeTrackIds = (h: Harness): (number | null)[] =>
  h.rntp.queue.map((i) => { const p = parseItemId(i.mediaId); return p.kind === 'unknown' ? null : p.trackId; });
const checkpoint = (h: Harness): ReturnType<typeof parseCheckpoint> => parseCheckpoint(h.files.data.get(ACTIVE_PLAY_FILE) ?? null);
const currentTrackId = (h: Harness): number | undefined => state(h).queue.tracks[state(h).queue.index]?.id;
const ended = { type: 'event.playback-state-changed', state: 'ended' } as unknown as BackgroundEvent;

async function started(ids: number[] = [1, 2, 3, 4, 5], opts: HarnessOptions = {}): Promise<Harness> {
  const h = createHarness(opts);
  await startLocal(h.deps, { tracks: tracks(...ids), startTrackId: ids[0] ?? null, shuffle: false, context: { type: 'playlist', playlist_id: 9 } });
  await deliver(h);
  return h;
}

/** Resolve-later promise, for appends still in flight. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('play delivery (plays never lost before the outbox has them)', () => {
  it('appends with the play id as the outbox id, a per-play entity key and the server known at play start', async () => {
    const h = await started();
    h.server.id = 'pi-2'; // identity changed after the play started
    h.clock.now += 60_000;
    h.rntp.finishTrack();
    await deliver(h);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue.mock.calls[0]?.slice(2)).toEqual([['play:play-1'], { id: 'play-1', serverId: 'pi-1' }]);
  });

  it('keeps a completed play in the checkpoint until the append resolves', async () => {
    const h = await started();
    const append = deferred();
    h.enqueue.mockImplementationOnce(() => append.promise);
    h.rntp.finishTrack();
    const delivering = deliver(h);
    await Promise.resolve();
    expect(checkpoint(h).completed.map((r) => r.id)).toEqual(['play-1']);
    append.resolve();
    await delivering;
    expect(checkpoint(h).completed).toEqual([]);
  });

  it('an append rejection keeps the play; the next start delivers it under the same id', async () => {
    const h = await started();
    h.enqueue.mockRejectedValue(new Error('outbox: no server identity'));
    h.rntp.finishTrack();
    await deliver(h);
    expect(checkpoint(h).completed.map((r) => r.id)).toEqual(['play-1']);

    const relaunched = createHarness({ files: h.files });
    await restoreLocal(relaunched.deps);
    await deliverPlays(relaunched.deps);
    // play-1 (failed append) plus play-2 (active at process death, closed as interrupted).
    expect(relaunched.enqueue.mock.calls.map((c) => c[3])).toEqual([{ id: 'play-1', serverId: 'pi-1' }, { id: 'play-2', serverId: 'pi-1' }]);
    expect(relaunched.enqueue.mock.calls[1]?.[1]).toMatchObject({ trackId: 2, endReason: 'interrupted' });
    expect(checkpoint(relaunched).completed).toEqual([]);
  });

  it('one rejected play does not hold back the others', async () => {
    const h = await started();
    h.enqueue.mockImplementation(async (_k, _p, _keys, opts) => {
      if (opts?.id === 'play-1') throw new Error('bad');
    });
    h.rntp.finishTrack();
    await deliver(h);
    h.rntp.finishTrack();
    await deliver(h);
    expect(h.enqueue.mock.calls.map((c) => c[2])).toContainEqual(['play:play-2']);
    expect(checkpoint(h).completed.map((r) => r.id)).toEqual(['play-1']);
  });

  it('a crashed play is moved into the checkpoint and the queue restores even when the append rejects', async () => {
    const h = await started();
    h.clock.now += 50_000;
    await handleLocalEvent(h.deps, { type: 'event.playback-progress-updated', mediaId: 'L|1|0|1', position: 50 } as unknown as BackgroundEvent);

    const relaunched = createHarness({ files: h.files });
    relaunched.enqueue.mockRejectedValue(new Error('headless: no server id'));
    await restoreLocal(relaunched.deps);
    await deliverPlays(relaunched.deps);
    expect(state(relaunched).ownership.owner).toBe('local');
    expect(state(relaunched).queue.tracks).toHaveLength(5);
    expect(checkpoint(relaunched)).toMatchObject({ active: null, completed: [{ id: 'play-1', endReason: 'interrupted', listenedMs: 50_000 }] });
  });

  it('a concurrent flush does not append the same play twice', async () => {
    const h = await started();
    const append = deferred();
    h.enqueue.mockImplementationOnce(() => append.promise);
    h.rntp.finishTrack();
    const first = deliver(h);
    const second = deliverPlays(h.deps);
    append.resolve();
    await Promise.all([first, second]);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('stale native events', () => {
  it('a delayed Ended from the previous queue does not advance a new queue', async () => {
    const h = await started([1]);
    h.rntp.finishTrack(); // queue [1] ends natively; JS hasn't seen the Ended yet
    const stale = h.rntp.events.splice(0);
    await startLocal(h.deps, { tracks: tracks(5, 6, 7), startTrackId: 5, shuffle: false, context: null });
    await deliver(h);
    for (const e of stale) await handleLocalEvent(h.deps, e);
    expect(currentTrackId(h)).toBe(5);
    expect(nativeTrackIds(h)).toEqual([5, 6, 7]);
  });

  it('the same Ended delivered twice ends the item once', async () => {
    const h = await started([1, 2, 3]);
    h.rntp.finishTrack();
    h.rntp.finishTrack();
    await deliver(h);
    h.rntp.finishTrack(); // track 3 ends: queue over
    await deliver(h);
    const enqueued = h.enqueue.mock.calls.length;
    await handleLocalEvent(h.deps, ended);
    expect(state(h).queue.ended).toBe(true);
    expect(h.enqueue.mock.calls.length).toBe(enqueued);
    expect(h.rntp.calls.filter((c) => c === 'setMediaItems')).toHaveLength(1);
  });

  it('two native transitions before JS handles the first: the cursor never moves back, the window stays clean', async () => {
    const h = await started([1, 2, 3, 4, 5, 6]);
    h.rntp.finishTrack(); // native -> 2
    h.rntp.finishTrack(); // native -> 3, before JS handled the first
    const [first, ...rest] = h.rntp.events.splice(0);
    if (first) await handleLocalEvent(h.deps, first);
    // The stale event (-> 2) must not pull the cursor back or edit the window around track 3.
    expect(nativeTrackIds(h)).toEqual([1, 2, 3]);
    expect(h.rntp.calls.filter((c) => c === 'addMediaItems')).toHaveLength(0);
    h.rntp.events = [...rest, ...h.rntp.events];
    await deliver(h);
    expect(currentTrackId(h)).toBe(3);
    expect(nativeTrackIds(h)).toEqual([3, 4, 5]);
    expect(state(h).session.itemId).toBe(h.rntp.getActiveMediaItem()?.mediaId);
  });

  it('an older transition delivered after a newer one is ignored', async () => {
    const h = await started([1, 2, 3, 4, 5, 6]);
    h.rntp.finishTrack();
    const [first] = h.rntp.events.filter((e) => e.type === 'event.media-item-transition');
    await deliver(h);
    h.rntp.finishTrack();
    await deliver(h);
    if (first) await handleLocalEvent(h.deps, first); // late duplicate of 1 -> 2
    expect(currentTrackId(h)).toBe(3);
    expect(nativeTrackIds(h)).toEqual([3, 4, 5]);
  });
});

describe('restore over a surviving native queue (JS runtime died, playback service did not)', () => {
  it('adopts the native item and generation without reloading, and keeps the active play', async () => {
    const h = await started();
    h.rntp.finishTrack();
    await deliver(h);
    persistPosition(h.deps);
    const enqueued = h.enqueue.mock.calls.length;

    const revived = createHarness({ files: h.files, rntp: h.rntp, idPrefix: 'rev' });
    await restoreLocal(revived.deps);
    await deliverAll(revived.rntp, handle(revived));
    expect(revived.rntp.calls.filter((c) => c === 'setMediaItems')).toHaveLength(1); // only the original load
    expect(state(revived).ownership).toEqual({ owner: 'local', generation: 1 });
    expect(currentTrackId(revived)).toBe(2);
    expect(state(revived).isPlaying).toBe(true);
    expect(state(revived).session.recorder.active?.id).toBe('play-2');
    expect(revived.enqueue).not.toHaveBeenCalled();
    expect(h.enqueue.mock.calls.length).toBe(enqueued);
  });

  it('follows a native advance that happened while JS was dead', async () => {
    const h = await started();
    persistPosition(h.deps);
    h.rntp.finishTrack(); // native moved on; no JS to see it
    h.rntp.events = [];

    const revived = createHarness({ files: h.files, rntp: h.rntp, idPrefix: 'rev' });
    await restoreLocal(revived.deps);
    await deliverPlays(revived.deps);
    expect(currentTrackId(revived)).toBe(2);
    expect(nativeTrackIds(revived)).toEqual([2, 3, 4]);
    expect(revived.enqueue.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ trackId: 1, endReason: 'interrupted' })]);
    expect(state(revived).session.recorder.active?.trackId).toBe(2);
  });

  it('a native queue it does not recognise is replaced, under a newer generation', async () => {
    const h = await started();
    persistPosition(h.deps);
    h.rntp.queue = [{ mediaId: '77', url: 'http://pi/77' }];
    h.rntp.active = 0;

    const revived = createHarness({ files: h.files, rntp: h.rntp, idPrefix: 'rev' });
    await restoreLocal(revived.deps);
    expect(state(revived).ownership.generation).toBeGreaterThan(1);
    expect(nativeTrackIds(revived)).toEqual([1, 2, 3]);
    expect(revived.rntp.playing).toBe(false);
  });
});

describe('listening time (load and buffering excluded)', () => {
  it('starts accruing only once the native player confirms playback of that item', async () => {
    const h = createHarness();
    h.rntp.autoReady = false;
    await startLocal(h.deps, { tracks: tracks(1, 2, 3), startTrackId: 1, shuffle: false, context: null });
    await deliver(h);
    h.clock.now += 4_000; // loading
    h.rntp.ready();
    await deliver(h);
    h.clock.now += 10_000;
    await localNext(h.deps);
    await deliver(h);
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({ trackId: 1, listenedMs: 10_000 });
  });

  it('a wall-clock jump does not change listening time', async () => {
    const h = await started();
    h.clock.now += 30_000;
    h.clock.wallSkew = -3_600_000;
    await localNext(h.deps);
    await deliver(h);
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({ trackId: 1, listenedMs: 30_000 });
  });
});
