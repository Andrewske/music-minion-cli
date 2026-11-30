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
import type { EnqueueCommand, FileStore } from './seams';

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
  /** play() was requested; with `autoReady` off, playing waits for ready(). */
  playWhenReady: boolean;
  /** True: an item plays the moment it is loaded. False: it buffers until ready(). */
  autoReady: boolean;
  state: string;
  /** The loading item finished buffering. */
  ready: () => void;
  positionSec: number;
  events: BackgroundEvent[];
  calls: string[];
  /** The current item plays out: auto transition, or Ended at the end. */
  finishTrack: () => void;
  /** The current item fails to load: Media3 goes idle and emits PlaybackError. */
  fail: () => void;
  getActiveMediaItem: () => MediaItem | null;
}

const ev = (e: Record<string, unknown>): BackgroundEvent => e as unknown as BackgroundEvent;

/** Media3 C.TIME_UNSET in seconds, as RNTP's getProgress() reports it after startup. */
const TIME_UNSET_SEC = -9_223_372_036_854_775 / 1000;

export function createFakeRntp(): FakeRntp {
  const f: FakeRntp = {
    queue: [], active: 0, playing: false, playWhenReady: false, autoReady: true, state: 'idle', positionSec: 0, events: [], calls: [],
    setMediaItems: (items, start = 0) => {
      f.calls.push('setMediaItems');
      f.queue = [...items];
      f.active = start;
      f.positionSec = 0;
      transition('playlistChanged');
      load();
    },
    addMediaItems: (items) => { f.calls.push('addMediaItems'); f.queue = [...f.queue, ...items]; },
    removeMediaItems: (from, to) => {
      f.calls.push(`removeMediaItems(${from},${to})`);
      f.queue = f.queue.filter((_, i) => i < from || i >= to);
      if (f.active >= to) f.active -= to - from;
      if (f.queue.length === 0) f.state = 'ended';
    },
    replaceMediaItem: (i, item) => {
      f.calls.push(`replaceMediaItem(${i})`);
      f.queue = f.queue.map((q, j) => (j === i ? item : q));
      if (i === f.active) load();
    },
    skipToNext: () => {
      f.calls.push('skipToNext');
      if (f.active + 1 >= f.queue.length) return;
      f.active += 1;
      f.positionSec = 0;
      transition('seek');
      load();
    },
    seekTo: (sec) => { f.calls.push(`seekTo(${sec})`); f.positionSec = sec; },
    play: () => { f.calls.push('play'); f.playWhenReady = true; if (f.state !== 'buffering') setPlaying(true); },
    pause: () => { f.calls.push('pause'); f.playWhenReady = false; setPlaying(false); },
    ready: () => { f.state = 'ready'; setPlaying(f.playWhenReady); },
    getPlaybackState: () => f.state as ReturnType<RntpPort['getPlaybackState']>,
    setRepeatMode: () => undefined,
    getQueue: () => f.queue,
    getActiveMediaItemIndex: () => (f.queue.length ? f.active : null),
    getActiveMediaItem: () => f.queue[f.active] ?? null,
    // Media3 reports C.TIME_UNSET (huge negative) with nothing loaded.
    getProgress: () => ({ position: f.positionSec, duration: f.queue.length ? 200 : TIME_UNSET_SEC }),
    isPlaying: () => f.playing,
    finishTrack: () => {
      if (f.active + 1 < f.queue.length) {
        f.active += 1;
        f.positionSec = 0;
        transition('auto');
        load();
        return;
      }
      f.state = 'ended';
      f.events.push(ev({ type: RNTP_MOCK.Event.PlaybackStateChanged, state: 'ended' }));
      setPlaying(false);
    },
    fail: () => {
      f.state = 'idle';
      setPlaying(false);
      f.events.push(ev({ type: RNTP_MOCK.Event.PlaybackError, code: 'source', message: 'load failed' }));
    },
  };
  /** A new item is current: it plays at once, or buffers until ready(). */
  function load(): void {
    f.state = f.autoReady ? 'ready' : 'buffering';
    if (!f.autoReady) setPlaying(false);
    else if (f.playWhenReady) setPlaying(true);
  }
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

export type EnqueueMock = ReturnType<typeof vi.fn<EnqueueCommand>>;

export interface Harness {
  deps: LocalDriverDeps;
  rntp: FakeRntp;
  files: ReturnType<typeof createMemoryFiles>;
  enqueue: EnqueueMock;
  /** `now` is the wall clock; the monotonic clock follows it unless `wallSkew` moves the wall alone. */
  clock: { now: number; wallSkew: number };
  reachable: { value: boolean };
  server: { id: string | null };
}

export interface HarnessOptions {
  files?: ReturnType<typeof createMemoryFiles>;
  /** Share a native player (JS runtime died, the playback service did not). */
  rntp?: FakeRntp;
  /** Play-id prefix; a revived runtime needs its own so ids never collide. */
  idPrefix?: string;
}

export function createHarness(opts: HarnessOptions = {}): Harness {
  const rntp = opts.rntp ?? createFakeRntp();
  const files = opts.files ?? createMemoryFiles();
  const enqueue: EnqueueMock = vi.fn<EnqueueCommand>(async () => undefined);
  const clock = { now: 1_000_000, wallSkew: 0 };
  const reachable = { value: false };
  const server = { id: 'pi-1' as string | null };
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
    now: () => clock.now + clock.wallSkew,
    monoNow: () => clock.now - 1_000_000 + 3,
    serverId: () => server.id,
    nativeReady: async () => undefined,
    newId: () => `${opts.idPrefix ?? 'play'}-${++id}`,
    rng: () => 0,
  };
  return { deps, rntp, files, enqueue, clock, reachable, server };
}

/** Deliver every pending native event (in order) through `handle`. */
export async function deliverAll(rntp: FakeRntp, handle: (e: BackgroundEvent) => Promise<void>): Promise<void> {
  while (rntp.events.length > 0) {
    const [event, ...rest] = rntp.events;
    rntp.events = rest;
    if (event) await handle(event);
  }
}

export interface ConnectingRntp extends RntpPort {
  readonly inner: FakeRntp;
  /** The Android controller finished connecting: getters read the service. */
  connect: () => void;
}

/**
 * RNTP on Android during controller startup: every getter returns its
 * default (empty queue, idle, not playing, zero progress) until connect(),
 * even though the playback service may already be playing. Writes go through.
 */
export function createConnectingRntp(inner: FakeRntp = createFakeRntp()): ConnectingRntp {
  let connected = false;
  const live = (): boolean => connected;
  return {
    ...inner,
    inner,
    connect: () => { connected = true; },
    getQueue: () => (live() ? inner.getQueue() : []),
    getActiveMediaItemIndex: () => (live() ? inner.getActiveMediaItemIndex() : null),
    getProgress: () => (live() ? inner.getProgress() : { position: 0, duration: 0 }),
    getPlaybackState: () => (live() ? inner.getPlaybackState() : ('idle' as ReturnType<RntpPort['getPlaybackState']>)),
    isPlaying: () => (live() ? inner.isPlaying() : false),
  };
}
