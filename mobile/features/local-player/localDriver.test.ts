import { describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent } from '@rntp/player';
import {
  MAX_CONSECUTIVE_ERRORS, handleLocalEvent, localNext, localPrev, restoreLocal, startLocal, takeOver,
  persistPosition, releaseToServer,
} from './localDriver';
import { createHarness, deliverAll, track, tracks } from './testHarness';
import type { Harness } from './testHarness';
import { parseItemId } from './mediaIds';
import { ACTIVE_PLAY_FILE } from './persistence';

vi.mock('@rntp/player', async () => (await import('./testHarness')).RNTP_MOCK);

const handle = (h: Harness) => (e: BackgroundEvent): Promise<void> => handleLocalEvent(h.deps, e);
const deliver = (h: Harness): Promise<void> => deliverAll(h.rntp, handle(h));
const nativeTrackIds = (h: Harness): (number | null)[] =>
  h.rntp.queue.map((i) => { const p = parseItemId(i.mediaId); return p.kind === 'unknown' ? null : p.trackId; });
const state = (h: Harness): ReturnType<Harness['deps']['store']['getState']> => h.deps.store.getState();
const payloads = (h: Harness): Record<string, unknown>[] => h.enqueue.mock.calls.map((c) => c[1] as Record<string, unknown>);

async function started(ids: number[] = [1, 2, 3, 4, 5]): Promise<Harness> {
  const h = createHarness();
  await startLocal(h.deps, { tracks: tracks(...ids), startTrackId: ids[0] ?? null, shuffle: false, context: { type: 'playlist', playlist_id: 9 } });
  await deliver(h);
  return h;
}

describe('startLocal', () => {
  it('queues current + next 2 natively, bumps the generation, no artwork', async () => {
    const h = await started();
    expect(state(h).ownership).toEqual({ owner: 'local', generation: 1 });
    expect(nativeTrackIds(h)).toEqual([1, 2, 3]);
    expect(h.rntp.queue.every((i) => i.artworkUrl === undefined)).toBe(true);
    expect(h.rntp.queue[0]?.mediaId).toBe('L|1|0|1');
    expect(h.rntp.playing).toBe(true);
  });
});

describe('native transitions', () => {
  it('a natural transition follows the native item, tops up and records the finished play', async () => {
    const h = await started();
    h.clock.now += 180_000;
    h.rntp.finishTrack();
    await deliver(h);
    expect(state(h).queue.index).toBe(1);
    expect(nativeTrackIds(h)).toEqual([2, 3, 4]);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue.mock.calls[0]?.[0]).toBe('play.record');
    expect(h.enqueue.mock.calls[0]?.[2]).toEqual(['play']);
    expect(payloads(h)[0]).toMatchObject({ trackId: 1, endReason: 'completed', listenedMs: 180_000, sourceType: 'local_file', playlistId: 9 });
  });

  it('the same transition delivered twice (foreground + headless) advances once', async () => {
    const h = await started();
    h.rntp.finishTrack();
    const [transition] = h.rntp.events;
    await deliver(h);
    if (transition) await handleLocalEvent(h.deps, transition);
    expect(state(h).queue.index).toBe(1);
    expect(nativeTrackIds(h)).toEqual([2, 3, 4]);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it('UI next uses the queued native item (skipToNext), lockscreen-style', async () => {
    const h = await started();
    await localNext(h.deps);
    await deliver(h);
    expect(h.rntp.calls.filter((c) => c === 'setMediaItems')).toHaveLength(1);
    expect(h.rntp.calls).toContain('skipToNext');
    expect(state(h).queue.index).toBe(1);
    expect(payloads(h)[0]).toMatchObject({ trackId: 1, endReason: 'skip' });
  });

  it('next racing a natural transition does not skip a track', async () => {
    const h = await started();
    h.rntp.finishTrack(); // native already moved to track 2, event not delivered yet
    await localNext(h.deps); // user pressed next on the stale UI (track 1)
    await deliver(h);
    // The press targeted slot 1, which is already playing: no second advance, no reload.
    expect(state(h).queue.index).toBe(1);
    expect(nativeTrackIds(h)).toEqual([2, 3, 4]);
    expect(h.rntp.calls.filter((c) => c === 'setMediaItems')).toHaveLength(1);
    expect(payloads(h)).toHaveLength(1);
  });

  it('prev within 3 s goes back a track by reloading the window', async () => {
    const h = await started();
    h.rntp.finishTrack();
    await deliver(h);
    h.rntp.positionSec = 1;
    await localPrev(h.deps);
    await deliver(h);
    expect(state(h).queue.index).toBe(0);
    expect(nativeTrackIds(h)).toEqual([1, 2, 3]);
    expect(payloads(h)[1]).toMatchObject({ trackId: 2, endReason: 'prev' });
  });

  it('drops items queued under an older generation', async () => {
    const h = await started();
    const stale = { type: 'event.media-item-transition', item: { mediaId: 'L|0|1|2', url: 'x' }, index: 1, reason: 'auto' };
    await handleLocalEvent(h.deps, stale as unknown as BackgroundEvent);
    expect(state(h).queue.index).toBe(0);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('ignores every event once the server owns playback again', async () => {
    const h = await started();
    await releaseToServer(h.deps);
    h.enqueue.mockClear();
    h.rntp.finishTrack();
    h.rntp.events.push({ type: 'event.playback-state-changed', state: 'ended' } as unknown as BackgroundEvent);
    await deliver(h);
    expect(state(h).ownership.owner).toBe('server');
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(state(h).queue.index).toBe(0);
  });

  it('Ended with the native queue exhausted advances from the local queue', async () => {
    const h = await started([1, 2]);
    h.rntp.finishTrack(); // -> 2
    await deliver(h);
    h.rntp.removeMediaItems(0, h.rntp.queue.length); // JS was frozen: nothing queued
    h.rntp.events.push({ type: 'event.playback-state-changed', state: 'ended' } as unknown as BackgroundEvent);
    await deliver(h);
    expect(state(h).isPlaying).toBe(false); // end of a repeat-off queue
    expect(state(h).queue.ended).toBe(true);
  });
});

describe('local file errors', () => {
  const error = { type: 'event.playback-error', code: 'source', message: 'x' } as unknown as BackgroundEvent;

  it('offline: skips to the next track and drops the file from the index', async () => {
    const h = await started();
    await handleLocalEvent(h.deps, error);
    await deliver(h);
    expect(h.deps.dropLocalFile).toHaveBeenCalledWith('2026/t1.mp3');
    expect(state(h).queue.index).toBe(1);
    expect(payloads(h)[0]).toMatchObject({ trackId: 1, endReason: 'error' });
  });

  it('API reachable: retries once via the stream URL, then skips', async () => {
    const h = await started();
    h.reachable.value = true;
    await handleLocalEvent(h.deps, error);
    expect(h.rntp.queue[0]?.url).toBe('http://pi/tracks/1/stream');
    expect(state(h).queue.index).toBe(0);
    await handleLocalEvent(h.deps, error);
    await deliver(h);
    expect(state(h).queue.index).toBe(1);
  });

  it('stops after repeated failures instead of walking the whole queue', async () => {
    const h = await started([1, 2, 3, 4, 5, 6, 7, 8]);
    for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) {
      await handleLocalEvent(h.deps, error);
      await deliver(h);
    }
    expect(state(h).error).not.toBeNull();
    expect(state(h).isPlaying).toBe(false);
  });
});

describe('takeover from the actual RNTP item', () => {
  function serverPlaying(): Harness {
    const h = createHarness();
    h.rntp.queue = [{ mediaId: '20', url: 'content://lib/20', artworkUrl: 'http://pi/art' }];
    h.rntp.active = 0;
    h.rntp.playing = true;
    h.rntp.positionSec = 42;
    return h;
  }

  it('keeps the playing item and position, queues the rest locally', () => {
    const h = serverPlaying();
    const ok = takeOver(h.deps, {
      serverQueue: tracks(10, 20, 30, 40), serverIndex: 1, serverTrack: track(20), activeTrackId: 20,
      context: null, shuffle: false, snapshot: null,
    }, null);
    expect(ok).toBe(true);
    expect(h.rntp.calls.some((c) => c === 'setMediaItems' || c.startsWith('seekTo') || c === 'pause')).toBe(false);
    expect(h.rntp.positionSec).toBe(42);
    expect(nativeTrackIds(h)).toEqual([20, 30, 40]);
    expect(state(h).queue.index).toBe(1);
    expect(state(h).isPlaying).toBe(true);
  });

  it('never records the server-started play, records the next local one', async () => {
    const h = serverPlaying();
    takeOver(h.deps, { serverQueue: tracks(20, 30, 40), serverIndex: 0, serverTrack: track(20), activeTrackId: 20, context: null, shuffle: false, snapshot: null }, null);
    h.rntp.finishTrack(); // 20 -> 30: 20 was the server's play
    await deliver(h);
    expect(h.enqueue).not.toHaveBeenCalled();
    h.clock.now += 60_000;
    h.rntp.finishTrack(); // 30 -> 40
    await deliver(h);
    expect(payloads(h)).toHaveLength(1);
    expect(payloads(h)[0]).toMatchObject({ trackId: 30, endReason: 'completed' });
  });
});

describe('persistence round trip', () => {
  it('kill + relaunch restores queue, slot and position, paused, as local', async () => {
    const h = await started();
    h.rntp.finishTrack();
    await deliver(h);
    h.rntp.positionSec = 95;
    persistPosition(h.deps);

    const relaunched = createHarness({ files: h.files });
    await restoreLocal(relaunched.deps);
    await deliverAll(relaunched.rntp, handle(relaunched));
    const s = state(relaunched);
    expect(s.ownership.owner).toBe('local');
    expect(s.restored).toBe(true);
    expect(s.queue.tracks.map((t) => t.id)).toEqual([1, 2, 3, 4, 5]);
    expect(s.queue.index).toBe(1);
    expect(relaunched.rntp.positionSec).toBe(95);
    expect(relaunched.rntp.playing).toBe(false);
    expect(nativeTrackIds(relaunched)).toEqual([2, 3, 4]);
  });

  it('closes the play that was active at process death at its last checkpoint', async () => {
    const h = await started();
    h.clock.now += 50_000;
    await handleLocalEvent(h.deps, { type: 'event.playback-progress-updated', position: 50 } as unknown as BackgroundEvent);
    expect(h.files.data.has(ACTIVE_PLAY_FILE)).toBe(true);
    h.clock.now += 999_999; // time after the checkpoint is unknown

    const relaunched = createHarness({ files: h.files });
    await restoreLocal(relaunched.deps);
    expect(relaunched.enqueue).toHaveBeenCalledTimes(1);
    expect(relaunched.enqueue.mock.calls[0]?.[1]).toMatchObject({ trackId: 1, endReason: 'interrupted', listenedMs: 50_000 });
    expect(relaunched.files.data.has(ACTIVE_PLAY_FILE)).toBe(false);
  });

  it('a failed crash-play enqueue still restores the queue and keeps the checkpoint', async () => {
    const h = await started();
    h.clock.now += 50_000;
    await handleLocalEvent(h.deps, { type: 'event.playback-progress-updated', position: 50 } as unknown as BackgroundEvent);

    const relaunched = createHarness({ files: h.files });
    relaunched.enqueue.mockRejectedValueOnce(new Error('no known server identity'));
    await restoreLocal(relaunched.deps);
    expect(state(relaunched).ownership.owner).toBe('local');
    expect(state(relaunched).queue.tracks.map((t) => t.id)).toEqual([1, 2, 3, 4, 5]);
    expect(relaunched.files.data.has(ACTIVE_PLAY_FILE)).toBe(true);
  });

  it('a server-owned last session restores nothing', async () => {
    const h = await started();
    await releaseToServer(h.deps);
    const relaunched = createHarness({ files: h.files });
    await restoreLocal(relaunched.deps);
    expect(state(relaunched).ownership.owner).toBe('server');
    expect(state(relaunched).restored).toBe(true);
    expect(relaunched.rntp.calls).toEqual([]);
  });
});
