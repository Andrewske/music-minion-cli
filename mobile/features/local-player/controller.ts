/**
 * Ownership switches between the server player and the local player
 * (plan Decision 3, Phase 2 items 5-6):
 *   (a) API lost mid-play -> takeover from the ACTUAL RNTP item + position.
 *   (b) A play started while the API is unreachable -> local queue.
 *   (c) Reconnect -> no automatic handoff; "Resume on server" hands back.
 * Every async step re-checks the generation it started under.
 */
import type { PlayContext, PlayerStore, Track } from '@music-minion/shared';
import { applyIfCurrent } from './ownership';
import { parseItemId } from './mediaIds';
import {
  deliverPlays, enforceQueueServer, fenceHolds, handbackSnapshot, releaseToServer, replaceUpcoming, startLocal, takeOver,
} from './localDriver';
import type { Handback, LocalDriverDeps } from './localDriver';
import type { ConnectivityPort, PreparedPlaylistsPort } from './seams';

export interface PlayRequestBody {
  readonly trackId: number;
  readonly context: PlayContext;
  readonly targetDeviceId: string;
  readonly sourceDeviceId: string;
  readonly startPositionMs: number;
  /** 409 instead of falling back to another track (PR #148). */
  readonly requireExactTrack?: boolean;
  /** When the server play the phone took over from really ended (ISO, UTC). */
  readonly previousPlayEndedAtUtc?: string;
  /** Position that server play had reached at takeover. */
  readonly previousPlayPositionMs?: number;
  /** radio_history id of that play: the server applies the two fields above only to that row. */
  readonly previousPlayHistoryId?: number;
}

/**
 * POST /player/play outcome. `ok` (200) and `conflict` (409) carry what the
 * server says is current: after a 200, the track it made current, the device
 * it made active and the history row it opened; after a 409, what it was
 * already playing (nothing changed).
 */
export interface CurrentFields {
  readonly currentTrackId: number | null;
  readonly positionMs: number | null;
  readonly activeDeviceId: string | null;
  readonly historyId: number | null;
}

export type PlayResult =
  | ({ readonly status: 'ok' | 'conflict' } & CurrentFields)
  | { readonly status: 'failed'; readonly message: string };

export const RESUME_FAILED_MESSAGE = 'Could not resume on the server';
export const RESUME_CONFLICT_MESSAGE = "The server can't play this track right now. Still playing on the phone.";
/** A 200 whose position differs by more than this from what we sent isn't our handback. */
export const POSITION_TOLERANCE_MS = 1_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const intOrNull = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null);

/** 200 body is flat; the 409 body nests the same fields under `detail`. */
const currentFields = (body: unknown): CurrentFields => {
  const flat = isRecord(body) && isRecord(body.detail) ? body.detail : body;
  if (!isRecord(flat)) return { currentTrackId: null, positionMs: null, activeDeviceId: null, historyId: null };
  return {
    currentTrackId: intOrNull(flat.current_track_id),
    positionMs: intOrNull(flat.position_ms),
    activeDeviceId: typeof flat.active_device_id === 'string' ? flat.active_device_id : null,
    historyId: intOrNull(flat.history_id),
  };
};

/** POST /player/play HTTP status + parsed JSON body (null if none) -> outcome. */
export const parsePlayResponse = (status: number, body: unknown): PlayResult => {
  if (status >= 200 && status < 300) return { status: 'ok', ...currentFields(body) };
  if (status === 409) return { status: 'conflict', ...currentFields(body) };
  return { status: 'failed', message: `POST /player/play: HTTP ${status}` };
};

export interface ControllerDeps {
  readonly driver: LocalDriverDeps;
  readonly server: { getState: () => PlayerStore };
  readonly connectivity: ConnectivityPort;
  readonly prepared: PreparedPlaylistsPort;
  /** Media id of RNTP's active item. */
  readonly activeMediaId: () => string | null;
  /** POST /player/play. Never rejects. */
  readonly postPlay: (body: PlayRequestBody) => Promise<PlayResult>;
  /** The server driver should treat `trackId` as already loaded (no restart). */
  readonly markServerLoaded: (trackId: number) => void;
  /**
   * Best effort: the server took a handback we then abandoned (the user
   * skipped meanwhile). Pause it, but only while `historyId` (the row that
   * handback opened) is still the server's open play, so a newer play on any
   * device is never paused (POST /player/pause {ifHistoryId}). Never rejects.
   */
  readonly cancelServerPlay: (historyId: number) => Promise<void>;
  /** Process-wide single-flight cell for "Resume on server" (one per app). */
  readonly handback: { current: Promise<boolean> | null };
}

const generationOf = (deps: ControllerDeps): number => deps.driver.store.getState().ownership.generation;
const ownershipOf = (deps: ControllerDeps): ReturnType<LocalDriverDeps['store']['getState']>['ownership'] =>
  deps.driver.store.getState().ownership;

const snapshotTracks = async (deps: ControllerDeps, context: PlayContext | null): Promise<readonly Track[] | null> => {
  const id = context?.playlist_id;
  if (id === undefined) return null;
  return (await deps.prepared.getPreparedPlaylist(id))?.tracks ?? null;
};

/** (a) Take over when this device is playing for the server and the API went away. */
export async function maybeTakeOver(deps: ControllerDeps): Promise<boolean> {
  const server = deps.server.getState();
  if (ownershipOf(deps).owner !== 'server' || !server.isThisDeviceActive) return false;
  const active = parseItemId(deps.activeMediaId());
  if (active.kind !== 'server') return false;
  const generation = generationOf(deps);
  const snapshot = await snapshotTracks(deps, server.currentContext);
  let taken = false;
  applyIfCurrent(() => ownershipOf(deps), generation, () => {
    const s = deps.server.getState();
    const input = {
      serverQueue: s.queue, serverIndex: s.queueIndex, serverTrack: s.currentTrack, activeTrackId: active.trackId,
      context: s.currentContext, shuffle: s.shuffleEnabled, snapshot, serverHistoryId: s.currentHistoryId,
    };
    taken = takeOver(deps.driver, input, s.currentContext);
  });
  return taken;
}

/**
 * Watch reachability and server identity; returns the unsubscribe. Coming
 * back retries undelivered plays; a different server drops a local queue
 * built for the old one.
 */
export function watchConnectivity(deps: ControllerDeps): () => void {
  const offReachable = deps.connectivity.subscribe((reachable) => {
    if (!reachable) void maybeTakeOver(deps);
    else void deliverPlays(deps.driver);
  });
  const offServer = deps.connectivity.subscribeServerId(() => { enforceQueueServer(deps.driver); });
  return () => { offReachable(); offServer(); };
}

const offlineTracks = async (deps: ControllerDeps, context: PlayContext, visible: readonly Track[]): Promise<readonly Track[]> => {
  const snapshot = await snapshotTracks(deps, context);
  if (snapshot) return snapshot;
  const ids = context.track_ids;
  if (!ids) return visible;
  const byId = new Map(visible.map((t) => [t.id, t]));
  return ids.map((id) => byId.get(id)).filter((t): t is Track => t !== undefined);
};

/**
 * (b) Play `track` in `context`. Unreachable API -> local queue from the
 * prepared snapshot (or the visible tracks). Reachable -> the server, handing
 * back first if local owned playback (starting something new is explicit).
 */
export async function playTracks(deps: ControllerDeps, track: Track, context: PlayContext, visible: readonly Track[]): Promise<void> {
  if (deps.connectivity.isApiReachable()) {
    if (ownershipOf(deps).owner === 'local') await releaseToServer(deps.driver);
    await deps.server.getState().play(track, context);
    return;
  }
  const tracks = await offlineTracks(deps, context, visible);
  const shuffle = context.shuffle ?? deps.server.getState().shuffleEnabled;
  const withStart = tracks.some((t) => t.id === track.id) ? tracks : [track, ...tracks];
  await startLocal(deps.driver, { tracks: withStart, startTrackId: track.id, shuffle, context });
}

/**
 * Play `track` on the local player regardless of reachability: callers that
 * work from on-device files (offline comparisons) must not hand audio to the
 * server even if it comes back mid-session.
 */
export async function playLocally(deps: ControllerDeps, track: Track, context: PlayContext, tracks: readonly Track[]): Promise<void> {
  const withStart = tracks.some((t) => t.id === track.id) ? tracks : [track, ...tracks];
  await startLocal(deps.driver, { tracks: withStart, startTrackId: track.id, shuffle: false, context });
}

/** Server context for the handback: the original one, else the local queue in order. */
export const handbackContext = (handback: Handback, queueIds: readonly number[]): PlayContext =>
  handback.context ?? { type: 'feed', track_ids: [...queueIds], shuffle: false };

/** Mirror the server's state optimistically so its driver doesn't restart the track. */
const adoptServerState = (deps: ControllerDeps, h: Handback, context: PlayContext): void => {
  const s = deps.server.getState();
  s.set({
    currentTrack: h.track, currentContext: context, isPlaying: true, positionMs: h.positionMs,
    trackStartedAt: Date.now() + s.clockOffset, activeDeviceId: s.thisDeviceId, isThisDeviceActive: true,
    playbackError: null,
  });
};

const handbackBody = (deps: ControllerDeps, h: Handback, context: PlayContext): PlayRequestBody => {
  const device = deps.server.getState().thisDeviceId;
  // Without the server's history id the server can't tell which row these
  // describe, so they are not sent (it closes the open row at now, capped).
  const previous = h.takeover && h.takeover.historyId !== null
    ? {
      previousPlayEndedAtUtc: h.takeover.endedAtUtc, previousPlayPositionMs: h.takeover.positionMs,
      previousPlayHistoryId: h.takeover.historyId,
    }
    : {};
  return {
    trackId: h.track.id, context, targetDeviceId: device, sourceDeviceId: device, startPositionMs: h.positionMs,
    requireExactTrack: true, ...previous,
  };
};

/** The server made exactly our track current, at our position, on this device. */
export const acceptedExactly = (result: PlayResult, body: PlayRequestBody): boolean =>
  result.status === 'ok' && result.currentTrackId === body.trackId && result.activeDeviceId === body.targetDeviceId &&
  result.positionMs !== null && Math.abs(result.positionMs - body.startPositionMs) <= POSITION_TOLERANCE_MS;

const canResume = (deps: ControllerDeps): boolean =>
  ownershipOf(deps).owner === 'local' && deps.connectivity.isApiReachable() && deps.connectivity.isRemoteControlReady();

/**
 * Local transport or connectivity moved during the POST: local keeps playing.
 * Undo the server side only when THIS request's handback took effect (our
 * track on this device, a known history row); the server pauses only while
 * that row is still open, so a newer play anywhere is left alone.
 */
const abandon = (deps: ControllerDeps, result: PlayResult, body: PlayRequestBody): false => {
  if (acceptedExactly(result, body) && result.status === 'ok' && result.historyId !== null) {
    void deps.cancelServerPlay(result.historyId);
  }
  return false;
};

/** The server refused, failed, or adopted something else: stay local and say so (never pause what it chose). */
const stayLocal = (deps: ControllerDeps, result: PlayResult): false => {
  const error = result.status === 'failed' ? RESUME_FAILED_MESSAGE : RESUME_CONFLICT_MESSAGE;
  deps.driver.store.setState({ error });
  return false;
};

/**
 * (c) "Resume on server": POST /player/play with the exact current track,
 * context and position (plus the taken-over server play's row and end),
 * targeting this device. Single-flight: a second call joins the first.
 * Ownership moves only if nothing moved while the POST was out (fence:
 * generation, queue slot, native item, any play/pause/seek/skip; and no
 * connectivity change) and the reply names our track at our position on this
 * device. Otherwise local keeps playing.
 */
export function resumeOnServer(deps: ControllerDeps): Promise<boolean> {
  const inflight = deps.handback.current;
  if (inflight) return inflight;
  const run = handBack(deps).finally(() => { deps.handback.current = null; });
  deps.handback.current = run;
  return run;
}

/** POST with a connectivity watch: any reachability/WS change meanwhile counts as moved. */
async function postWatched(deps: ControllerDeps, body: PlayRequestBody): Promise<{ result: PlayResult; moved: boolean }> {
  let moved = false;
  const off = deps.connectivity.subscribe(() => { moved = true; });
  try {
    const result = await deps.postPlay(body);
    return { result, moved: moved || !canResume(deps) };
  } finally {
    off();
  }
}

async function handBack(deps: ControllerDeps): Promise<boolean> {
  const handback = canResume(deps) ? handbackSnapshot(deps.driver) : null;
  if (!handback) return false;
  const { queue } = deps.driver.store.getState();
  const context = handbackContext(handback, queue.tracks.slice(queue.index).map((t) => t.id));
  const body = handbackBody(deps, handback, context);
  const { result, moved } = await postWatched(deps, body);
  if (moved || !fenceHolds(deps.driver, handback.fence)) return abandon(deps, result, body);
  if (!acceptedExactly(result, body)) return stayLocal(deps, result);
  adoptServerState(deps, handback, context);
  deps.markServerLoaded(handback.track.id);
  await releaseToServer(deps.driver);
  return true;
}

export interface OrganizerPlayInput {
  readonly sessionId: string;
  readonly playlistId: number;
  /** Unassigned tracks: all of them online, only on-device ones offline. */
  readonly pool: readonly Track[];
  readonly startTrackId: number | null;
}

export const organizerContext = (input: OrganizerPlayInput): PlayContext => ({
  type: 'organizer', session_id: input.sessionId, playlist_id: input.playlistId, shuffle: true,
});

/**
 * Play a session's unassigned pool. Reachable: the server's organizer loop
 * (it recomputes the queue on every assign). Offline: a shuffled local queue
 * over the pool, kept in step by `syncOrganizerQueue`.
 */
export async function playOrganizer(deps: ControllerDeps, input: OrganizerPlayInput): Promise<boolean> {
  const start = input.pool.find((t) => t.id === input.startTrackId) ?? input.pool[0];
  if (!start) return false;
  const context = organizerContext(input);
  if (deps.connectivity.isApiReachable()) {
    if (ownershipOf(deps).owner === 'local') await releaseToServer(deps.driver);
    await deps.server.getState().play(start, context);
    return true;
  }
  await startLocal(deps.driver, { tracks: input.pool, startTrackId: start.id, shuffle: true, context });
  return true;
}

/** True when local playback is this session's organizer queue. */
export const isLocalOrganizerFor = (deps: ControllerDeps, sessionId: string): boolean => {
  const s = deps.driver.store.getState();
  return s.ownership.owner === 'local' && s.context?.type === 'organizer' && s.context.session_id === sessionId;
};

/** After an assign/unassign: the local organizer queue follows the projected pool. */
export function syncOrganizerQueue(deps: ControllerDeps, sessionId: string, pool: readonly Track[]): boolean {
  if (!isLocalOrganizerFor(deps, sessionId)) return false;
  replaceUpcoming(deps.driver, pool);
  return true;
}
