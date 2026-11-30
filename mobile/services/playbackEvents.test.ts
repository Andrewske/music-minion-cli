import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setMediaItem = vi.fn();
const next = vi.fn();
const setPlaybackError = vi.fn();
const storeState = {
  currentTrack: { id: 7, title: 'Dead Track', artist: 'A', duration: 200 },
  isPlaying: true,
  lastPrunedTrackId: null,
  lastPrunedAt: null,
  next,
  setPlaybackError,
};

vi.mock('@rntp/player', () => ({
  default: { setMediaItem, play: vi.fn(), addEventListener: vi.fn() },
  Event: { PlaybackStateChanged: 'state', PlaybackError: 'error' },
  PlaybackState: { Ready: 'ready', Ended: 'ended' },
}));

const localOwns = { value: false };
const handleLocalPlaybackEvent = vi.fn(async () => undefined);
const restore = { done: Promise.resolve() };
vi.mock('../stores/localPlayer', () => ({
  localOwnsPlayback: () => localOwns.value,
  handleLocalPlaybackEvent,
  // Same contract as createOwnerRouter: wait for the restore, then route.
  routeByOwner: async <T>(local: () => Promise<T>, server: () => Promise<T>): Promise<T> => {
    await restore.done;
    return localOwns.value ? local() : server();
  },
}));

vi.mock('../stores/playerStore', () => ({
  usePlayerStore: { getState: () => storeState },
}));

vi.mock('./e2eHooks', () => ({
  resolveStreamUrl: (id: number) => `http://test/tracks/${id}/stream`,
  isBadStreamTarget: () => false,
}));

const dropRelpath = vi.fn();
const localEntries: Record<string, string> = {};
vi.mock('../stores/localLibraryStore', () => ({
  useLocalLibraryStore: {
    getState: () => ({
      lookup: (relpath: string | null | undefined) => (relpath ? localEntries[relpath] ?? null : null),
      dropRelpath,
    }),
  },
}));

vi.mock('@music-minion/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@music-minion/shared')>();
  return {
    ...actual,
    getStreamUrl: (id: number) => `http://test/tracks/${id}/stream`,
    getDefaultApiClient: () => ({ getBaseUrl: () => 'http://test' }),
    probeStreamForReauth: vi.fn(async () => false),
  };
});

const errorEvent = { type: 'error', code: 'source', message: 'Source error' } as never;

describe('handlePlaybackEvent error path', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    setMediaItem.mockClear();
    next.mockClear();
    setPlaybackError.mockClear();
    dropRelpath.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('escalates a fast retry failure (<1s) to banner + skip', async () => {
    const { handlePlaybackEvent, resetRetryTracking } = await import('./playbackEvents');
    resetRetryTracking();

    handlePlaybackEvent(errorEvent);
    await vi.advanceTimersByTimeAsync(10); // reauth probe resolves → retry
    expect(setMediaItem).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300); // retry 404s quickly
    handlePlaybackEvent(errorEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(setPlaybackError).toHaveBeenCalledWith('Failed to load: Dead Track');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('still drops a duplicate delivery of the same error', async () => {
    const { handlePlaybackEvent, resetRetryTracking } = await import('./playbackEvents');
    resetRetryTracking();

    handlePlaybackEvent(errorEvent);
    handlePlaybackEvent(errorEvent); // same physical event, second listener
    await vi.advanceTimersByTimeAsync(10);

    expect(setMediaItem).toHaveBeenCalledTimes(1);
    expect(setPlaybackError).not.toHaveBeenCalled();
  });

  it('falls back from a failed on-device file to the stream without probing', async () => {
    localEntries['EDM/2026/dead.mp3'] = 'content://local/dead.mp3';
    const shared = await import('@music-minion/shared');
    const probe = vi.mocked(shared.probeStreamForReauth);
    probe.mockClear();
    const { resolvePlaybackUri } = await import('./playbackSource');
    const { handlePlaybackEvent, resetRetryTracking } = await import('./playbackEvents');
    resetRetryTracking();

    const source = resolvePlaybackUri({ id: 7, library_relpath: 'EDM/2026/dead.mp3' });
    expect(source).toEqual({ kind: 'local', url: 'content://local/dead.mp3', relpath: 'EDM/2026/dead.mp3' });

    handlePlaybackEvent(errorEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(dropRelpath).toHaveBeenCalledWith('EDM/2026/dead.mp3');
    expect(probe).not.toHaveBeenCalled();
    expect(setMediaItem).toHaveBeenCalledTimes(1);
    expect(setMediaItem.mock.calls[0][0].url).toBe('http://test/tracks/7/stream');
    expect(setPlaybackError).not.toHaveBeenCalled();

    // The stream failing too goes through the normal policy (probe → retry).
    await vi.advanceTimersByTimeAsync(300);
    handlePlaybackEvent(errorEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(setMediaItem).toHaveBeenCalledTimes(2);
    expect(dropRelpath).toHaveBeenCalledTimes(1);
    delete localEntries['EDM/2026/dead.mp3'];
  });
});

describe('handlePlaybackEvent ended path (background handler contract)', () => {
  beforeEach(() => {
    vi.resetModules();
    next.mockReset();
  });

  it('returns the advance promise so the headless handler can await it', async () => {
    let finishAdvance: () => void = () => undefined;
    next.mockReturnValue(new Promise<void>((resolve) => (finishAdvance = resolve)));
    const { handlePlaybackEvent } = await import('./playbackEvents');

    // RNTP 5.13 normalizes headless data to { type, ...payload }
    const work = handlePlaybackEvent({ type: 'state', state: 'ended' } as never);
    let settled = false;
    void work.then(() => (settled = true));
    await Promise.resolve();

    expect(next).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finishAdvance();
    await work;
    expect(settled).toBe(true);
  });

  it('dedupes a second Ended delivery without advancing twice', async () => {
    next.mockResolvedValue(undefined);
    const { handlePlaybackEvent } = await import('./playbackEvents');
    const ended = { type: 'state', state: 'ended' } as never;

    await handlePlaybackEvent(ended);
    await handlePlaybackEvent(ended);

    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('handlePlaybackEvent ownership routing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    next.mockReset();
    next.mockResolvedValue(undefined);
    setMediaItem.mockClear();
    handleLocalPlaybackEvent.mockClear();
    localOwns.value = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    localOwns.value = false;
  });

  it('an Ended that arrives after a takeover advances the LOCAL queue, never POSTs /next', async () => {
    const { handlePlaybackEvent } = await import('./playbackEvents');
    localOwns.value = true;
    await handlePlaybackEvent({ type: 'state', state: 'ended' } as never);
    expect(handleLocalPlaybackEvent).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it('cold start: an Ended delivered before the restore finishes waits and reaches the persisted (local) owner', async () => {
    const { handlePlaybackEvent } = await import('./playbackEvents');
    let finishRestore = (): void => undefined;
    restore.done = new Promise<void>((r) => { finishRestore = r; });
    const handled = handlePlaybackEvent({ type: 'state', state: 'ended' } as never);
    await vi.advanceTimersByTimeAsync(10);
    expect(next).not.toHaveBeenCalled(); // in-memory owner is still the default 'server'
    localOwns.value = true; // restore applied the persisted owner
    finishRestore();
    await handled;
    restore.done = Promise.resolve();
    expect(handleLocalPlaybackEvent).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it('a server error-skip timer that fires after a takeover does nothing', async () => {
    const { handlePlaybackEvent, resetRetryTracking } = await import('./playbackEvents');
    resetRetryTracking();
    handlePlaybackEvent(errorEvent);
    await vi.advanceTimersByTimeAsync(300);
    handlePlaybackEvent(errorEvent); // retry failed: skip scheduled
    await vi.advanceTimersByTimeAsync(10);
    localOwns.value = true; // server lost before the 2 s skip fires
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next).not.toHaveBeenCalled();
  });
});
