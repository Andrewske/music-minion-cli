/**
 * Test-only fakes: an in-memory RNTP that behaves like Media3's queue
 * (transitions, ended, removal index shifts) and records the events it would
 * emit, plus deps for the local driver. Tests deliver events explicitly so
 * they can interleave them with ownership switches.
 */
import { vi } from 'vitest';
import type { BackgroundEvent, MediaItem, MediaItemTransitionReason } from '@rntp/player';
import type { Track } from '@music-minion/shared';
import { createLocalPlayerStore } from './localPlayerStore';
import type { LocalDriverDeps, RntpPort } from './localDriver';
import type { FileStore } from './seams';

export const RNTP_MOCK = {
  Event: {
    PlaybackStateChanged: 'event.playback-state-changed',
    IsPlayingChanged: 'event.is-playing-changed',
    MediaItemTransition: 'event.media-item-transition',
    PlaybackError: 'event.playback-error',
    PlaybackProgressUpdated: 'event.playback-progress-updated',
  },
  PlaybackState: { Idle: 'idle', Ready: 'ready', Buffering: 'buffering', Ended: 'ended', Error: 'error' },
  RepeatMode: { Off: 'off', One: 'one', All: 'all' },
};

export const track = (id: number, extra: Partial<Track> = {}): Track => ({
  id, title: `T${id}`, artist: `A${id}`, duration: 200, library_relpath: `2026/t${id}.mp3`, ...extra,
});

export const tracks = (...ids: number[]): Track[] => ids.map((id) => track(id));

export interface FakeRntp extends RntpPort {
  queue: MediaItem[];
  active: number;
  playing: boolean;
  positionSec: number;
  events: BackgroundEvent[];
  calls: string[];
  /** The current item plays out: auto transition, or Ended at the end. */
  finishTrack: () => void;
  getActiveMediaItem: () => MediaItem | null;
}

const ev = (e: Record<string, unknown>): BackgroundEvent => e as unknown as BackgroundEvent;

export function createFakeRntp(): FakeRntp {
  const f: FakeRntp = {
    queue: [], active: 0, playing: false, positionSec: 0, events: [], calls: [],
    setMediaItems: (items, start = 0) => {
      f.calls.push('setMediaItems');
      f.queue = [...items];
      f.active = start;
      f.positionSec = 0;
      transition('playlistChanged');
    },
    addMediaItems: (items) => { f.calls.push('addMediaItems'); f.queue = [...f.queue, ...items]; },
    removeMediaItems: (from, to) => {
      f.calls.push(`removeMediaItems(${from},${to})`);
      f.queue = f.queue.filter((_, i) => i < from || i >= to);
      if (f.active >= to) f.active -= to - from;
    },
    replaceMediaItem: (i, item) => { f.calls.push(`replaceMediaItem(${i})`); f.queue = f.queue.map((q, j) => (j === i ? item : q)); },
    skipToNext: () => {
      f.calls.push('skipToNext');
      if (f.active + 1 >= f.queue.length) return;
      f.active += 1;
      f.positionSec = 0;
      transition('seek');
    },
    seekTo: (sec) => { f.calls.push(`seekTo(${sec})`); f.positionSec = sec; },
    play: () => { f.calls.push('play'); setPlaying(true); },
    pause: () => { f.calls.push('pause'); setPlaying(false); },
    setRepeatMode: () => undefined,
    getQueue: () => f.queue,
    getActiveMediaItemIndex: () => (f.queue.length ? f.active : null),
    getActiveMediaItem: () => f.queue[f.active] ?? null,
    getProgress: () => ({ position: f.positionSec }),
    isPlaying: () => f.playing,
    finishTrack: () => {
      if (f.active + 1 < f.queue.length) {
        f.active += 1;
        f.positionSec = 0;
        transition('auto');
      } else f.events.push(ev({ type: RNTP_MOCK.Event.PlaybackStateChanged, state: 'ended' }));
    },
  };
  function transition(reason: MediaItemTransitionReason): void {
    f.events.push(ev({ type: RNTP_MOCK.Event.MediaItemTransition, item: f.queue[f.active] ?? null, index: f.active, reason }));
  }
  function setPlaying(playing: boolean): void {
    if (playing !== f.playing) f.events.push(ev({ type: RNTP_MOCK.Event.IsPlayingChanged, playing }));
    f.playing = playing;
  }
  return f;
}

export function createMemoryFiles(): FileStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    read: async (name) => data.get(name) ?? null,
    write: (name, text) => { data.set(name, text); },
    remove: (name) => { data.delete(name); },
  };
}

export interface Harness {
  deps: LocalDriverDeps;
  rntp: FakeRntp;
  files: ReturnType<typeof createMemoryFiles>;
  enqueue: ReturnType<typeof vi.fn>;
  clock: { now: number };
  reachable: { value: boolean };
}

export function createHarness(opts: { files?: ReturnType<typeof createMemoryFiles> } = {}): Harness {
  const rntp = createFakeRntp();
  const files = opts.files ?? createMemoryFiles();
  const enqueue = vi.fn(async () => undefined);
  const clock = { now: 1_000_000 };
  const reachable = { value: false };
  let id = 0;
  const deps: LocalDriverDeps = {
    store: createLocalPlayerStore(),
    rntp,
    resolve: (t) => ({ kind: 'local', url: `content://lib/${t.id}`, relpath: t.library_relpath ?? null }),
    streamSource: (trackId) => ({ kind: 'stream', url: `http://pi/tracks/${trackId}/stream`, relpath: null }),
    dropLocalFile: vi.fn(),
    isApiReachable: () => reachable.value,
    enqueueCommand: enqueue,
    files,
    now: () => clock.now,
    newId: () => `play-${++id}`,
    rng: () => 0,
  };
  return { deps, rntp, files, enqueue, clock, reachable };
}

/** Deliver every pending native event (in order) through `handle`. */
export async function deliverAll(rntp: FakeRntp, handle: (e: BackgroundEvent) => Promise<void>): Promise<void> {
  while (rntp.events.length > 0) {
    const [event, ...rest] = rntp.events;
    rntp.events = rest;
    if (event) await handle(event);
  }
}
