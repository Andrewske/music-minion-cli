/**
 * Single owner of RNTP playback event side-effects: advance-on-end and
 * error retry/skip/circuit-breaker.
 *
 * WHY ONE MODULE (dedupe decision): RNTP's Android layer delivers each event
 * to EXACTLY ONE JS path — the foreground NativeEventEmitter when the app
 * process is foregrounded, or the 'TrackPlayerServiceBridge' headless task
 * when backgrounded (see @rntp/player android EventBroker.kt: a registered
 * background handler receives every event while the app is backgrounded).
 * So neither path can be
 * dropped: the foreground listener never fires while backgrounded and vice
 * versa. Both entry points (usePlaybackEngine's listeners and the background handler
 * in services/playback.ts) therefore delegate HERE, so end/error logic exists
 * once. Module-level timestamp guards additionally collapse duplicates from
 * (a) the foreground/background transition edge and (b) repeated usePlaybackEngine
 * mounts (PlayerBar + NowPlaying) — historically each mount registered its
 * own listeners and double-advanced on Ended.
 */
import TrackPlayer, {
  Event,
  PlaybackState,
  type BackgroundEvent,
} from '@rntp/player';
import {
  getStreamUrl,
  getDefaultApiClient,
  recordError,
  clearErrorWindow,
  decidePlaybackError,
  shouldSuppressPrunedSkip,
  probeStreamForReauth,
  initialErrorWindow,
  PLAYBACK_BREAKER_MESSAGE,
  SOUNDCLOUD_REAUTH_MESSAGE,
  type ErrorWindowState,
  type PlayerStore,
} from '@music-minion/shared';
import { usePlayerStore } from '../stores/playerStore';
import { dropFailedLocalFile, loadedLocalSource, resolveStreamSource } from './playbackSource';
import { handleLocalPlaybackEvent, localOwnsPlayback, routeByOwner } from '../stores/localPlayer';

/** Same physical event surfacing twice (dual listeners, fg/bg edge) lands well inside this. */
const DEDUPE_WINDOW_MS = 1_000;
/** Delay before skipping a dead track — matches previous mobile behavior. */
const SKIP_DELAY_MS = 2_000;

// ── Module state (one JS runtime serves both foreground and headless paths) ──
let errorWindow: ErrorWindowState = initialErrorWindow;
let retriedTrackId: number | null = null;
let lastEndedHandledAt = 0;
let lastErrorHandledAt = 0;
/** When the last in-place retry was issued — errors after it are NEW events. */
let retryIssuedAt = 0;
let skipTimer: ReturnType<typeof setTimeout> | null = null;
let foregroundListenersRegistered = false;

/** Backend artwork URL — baseUrl already includes the `/api` prefix. */
function getArtworkUrl(trackId: number): string {
  return `${getDefaultApiClient().getBaseUrl()}/tracks/${trackId}/artwork`;
}

/**
 * New playthrough — give the incoming track its one in-place retry.
 * Called by usePlaybackEngine's load effect, which is already gated on track change.
 */
export function resetRetryTracking(): void {
  retriedTrackId = null;
}

/** Re-set the current media item with `url`; returns false if RNTP threw. */
function reloadCurrentTrack(store: PlayerStore, url: string): boolean {
  const track = store.currentTrack;
  if (!track) return false;
  retryIssuedAt = Date.now();
  try {
    TrackPlayer.setMediaItem({
      mediaId: String(track.id),
      url,
      title: track.title,
      artist: track.artist ?? 'Unknown Artist',
      duration: track.duration,
      artworkUrl: getArtworkUrl(track.id),
    });
    if (store.isPlaying) TrackPlayer.play();
    return true;
  } catch {
    return false;
  }
}

/**
 * Retry the SAME track once by re-setting the media item. The cache-buster
 * forces a fresh request through the backend proxy → fresh signed SoundCloud
 * CDN URL (mirrors web's retrySameTrack re-resolve).
 */
function retryCurrentTrack(store: PlayerStore): void {
  const track = store.currentTrack;
  if (!track) return;
  const url = `${resolveStreamSource(track.id).url}?retry=${Date.now()}`;
  if (reloadCurrentTrack(store, url)) return;
  // Retry mechanics failed outright — surface and fall through to skip path
  store.setPlaybackError(`Failed to load: ${track.title}`);
  scheduleSkip(track.id);
}

/**
 * An on-device file failed (moved/replaced by Syncthing, revoked grant,
 * unsupported codec). Not a server problem, so no reauth probe and no error
 * window entry: forget the file and stream the track once instead. A stream
 * failure after this goes through the normal policy.
 */
function fallBackFromLocalFile(trackId: number | null): boolean {
  const local = loadedLocalSource(trackId);
  if (!local || trackId === null || !local.relpath) return false;
  dropFailedLocalFile(local.relpath);
  const store = usePlayerStore.getState();
  if (reloadCurrentTrack(store, resolveStreamSource(trackId).url)) return true;
  store.setPlaybackError(`Failed to load: ${store.currentTrack?.title ?? 'Unknown'}`);
  scheduleSkip(trackId);
  return true;
}

function scheduleSkip(erroredTrackId: number | null): void {
  if (skipTimer !== null) return;
  skipTimer = setTimeout(() => {
    skipTimer = null;
    // Re-read state at FIRE time: if the server pruned this dead track
    // (playback:state broadcast with pruned_track_id) it already advanced —
    // firing next() too would double-advance past a good track.
    // Local took over while the timer ran: the server queue no longer drives RNTP.
    if (localOwnsPlayback()) return;
    const store = usePlayerStore.getState();
    if (shouldSuppressPrunedSkip(erroredTrackId, store.lastPrunedTrackId, store.lastPrunedAt, Date.now())) {
      return;
    }
    store.next();
  }, SKIP_DELAY_MS);
}

function handleEnded(now: number): Promise<void> {
  if (now - lastEndedHandledAt < DEDUPE_WINDOW_MS) return Promise.resolve();
  lastEndedHandledAt = now;

  const store = usePlayerStore.getState();
  // Comparison mode drives its own A/B switching
  if (store.currentContext?.type === 'comparison') return Promise.resolve();
  return store.next();
}

/**
 * Duplicate = a second delivery of the error we already handled: inside the
 * dedupe window AND no retry issued since. A fast-failing URL (404 on the
 * LAN) re-errors within ~300ms of the retry; that is a NEW error and must
 * escalate to skip, or playback sits dead with no banner (found by
 * .maestro/09_bad_stream_skip.yml).
 */
function isDuplicateError(now: number): boolean {
  return now - lastErrorHandledAt < DEDUPE_WINDOW_MS && lastErrorHandledAt > retryIssuedAt;
}

function handleError(now: number): Promise<void> {
  if (isDuplicateError(now)) return Promise.resolve();
  lastErrorHandledAt = now;

  // Capture the errored track id NOW — a server prune may advance
  // currentTrack while the reauth probe is in flight.
  const trackId = usePlayerStore.getState().currentTrack?.id ?? null;
  if (fallBackFromLocalFile(trackId)) return Promise.resolve();
  return resolvePlaybackError(trackId, now);
}

/**
 * Reauth probe FIRST (~3s timeout): RNTP hides HTTP status, and a revoked
 * SoundCloud session 503s every SC stream — retry/skip would 503-walk the
 * whole queue. Reauth is persistent: it never counts toward the error window
 * and never auto-skips. Probe failure/non-503 falls back to normal policy.
 */
async function resolvePlaybackError(trackId: number | null, now: number): Promise<void> {
  if (trackId != null && (await probeStreamForReauth(getStreamUrl(trackId)))) {
    usePlayerStore.getState().setPlaybackError(SOUNDCLOUD_REAUTH_MESSAGE);
    return;
  }
  // The probe can take seconds: a takeover meanwhile owns RNTP now.
  if (localOwnsPlayback()) return;
  applyErrorPolicy(trackId, now);
}

function applyErrorPolicy(trackId: number | null, now: number): void {
  errorWindow = recordError(errorWindow, now);
  const store = usePlayerStore.getState();
  const decision = decidePlaybackError(errorWindow, trackId, retriedTrackId);

  if (decision === 'breaker') {
    // Persistent error; NO further skips — stops the runaway walk through a
    // dead/offline queue. User recovers via the banner's Retry (retryPlayback)
    // or organically: a successful load clears the window below.
    store.setPlaybackError(PLAYBACK_BREAKER_MESSAGE);
    return;
  }

  if (decision === 'retry' && trackId != null) {
    retriedTrackId = trackId;
    retryCurrentTrack(store);
    return;
  }

  store.setPlaybackError(`Failed to load: ${store.currentTrack?.title ?? 'Unknown'}`);
  scheduleSkip(trackId);
}

/**
 * Process one RNTP event. Safe to call from BOTH the foreground listeners and
 * the background headless handler — timestamp guards make it idempotent per
 * physical event.
 *
 * Returns the advance / error-resolution work so the background handler can
 * await it: RNTP 5.12+ holds a wakelock (up to 5s) only while the returned
 * promise is pending; discarded work can freeze until the app is reopened.
 * Never rejects (store.next() and the probe swallow their own errors).
 */
export function handlePlaybackEvent(event: BackgroundEvent): Promise<void> {
  // Local mode: the local driver owns every event (incl. an Ended that raced
  // the takeover, which advances the local queue instead of POSTing /next).
  // Routed after the local restore: a backlogged event replayed into a
  // freshly booted (headless) runtime must reach the persisted owner.
  return routeByOwner(() => handleLocalPlaybackEvent(event), () => handleServerEvent(event));
}

function handleServerEvent(event: BackgroundEvent): Promise<void> {
  switch (event.type) {
    case Event.PlaybackStateChanged: {
      if (event.state === PlaybackState.Ready) {
        // Successful load — sliding error window self-recovers (web: canplay)
        errorWindow = clearErrorWindow();
      } else if (event.state === PlaybackState.Ended) {
        return handleEnded(Date.now());
      }
      return Promise.resolve();
    }
    case Event.PlaybackError:
      return handleError(Date.now());
    default:
      return Promise.resolve();
  }
}

/**
 * Register app-lifetime foreground listeners exactly once, no matter how many
 * usePlaybackEngine mounts (hot reload, remounts). Never
 * unregistered — playback events must be handled for the app's whole life.
 */
export function registerForegroundPlaybackListeners(): void {
  if (foregroundListenersRegistered) return;
  foregroundListenersRegistered = true;

  // Listeners return the work promise (RNTP 5.12+ awaits it while backgrounded
  // when no background handler is registered; ignored in the foreground).
  TrackPlayer.addEventListener(Event.PlaybackStateChanged, (event) =>
    handlePlaybackEvent({ type: Event.PlaybackStateChanged, state: event.state })
  );
  TrackPlayer.addEventListener(Event.PlaybackError, (event) =>
    handlePlaybackEvent({
      type: Event.PlaybackError,
      code: event.code,
      message: event.message,
    })
  );
  // Local mode only (server mode ignores them): native queue transitions,
  // play/pause for play recording, 5 s progress checkpoints.
  TrackPlayer.addEventListener(Event.MediaItemTransition, (event) =>
    handlePlaybackEvent({ type: Event.MediaItemTransition, ...event })
  );
  TrackPlayer.addEventListener(Event.IsPlayingChanged, (event) =>
    handlePlaybackEvent({ type: Event.IsPlayingChanged, ...event })
  );
  TrackPlayer.addEventListener(Event.PlaybackProgressUpdated, (event) =>
    handlePlaybackEvent({ type: Event.PlaybackProgressUpdated, ...event })
  );
}
