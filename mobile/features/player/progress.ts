/**
 * Playback position helpers shared by the mini bar progress line and the
 * full player's seek slider.
 */

export interface PositionInput {
  isThisDeviceActive: boolean;
  /** RNTP position in seconds (only meaningful when this device plays). */
  localPositionSec: number;
  /** Store-derived position in ms (getCurrentPosition), for remote playback. */
  remotePositionMs: number;
  /** Track duration in seconds; the position never runs past it. */
  durationSec: number | undefined;
}

/**
 * Seconds into the track, from RNTP here or the synced store elsewhere.
 * The remote value is extrapolated from the last broadcast (positionMs +
 * time since trackStartedAt), so it keeps growing if the playing device
 * stalls or never reports the track change. Clamp it to the duration.
 */
export function playbackPositionSec(input: PositionInput): number {
  const sec = input.isThisDeviceActive ? input.localPositionSec : input.remotePositionMs / 1000;
  return clampToDuration(Number.isFinite(sec) && sec > 0 ? sec : 0, input.durationSec);
}

/** How long after a seek the store's optimistic position beats RNTP's poll. */
export const SEEK_SETTLE_MS = 1500;

/**
 * Whether to read the store clock instead of RNTP. Always for a remote
 * device; locally only right after a seek, before RNTP's 1Hz poll catches
 * up (otherwise the slider thumb would snap back for up to a second).
 */
export function readsStoreClock(isThisDeviceActive: boolean, msSinceSeek: number): boolean {
  return !isThisDeviceActive || (msSinceSeek >= 0 && msSinceSeek < SEEK_SETTLE_MS);
}

/** Cap at the duration when it is known; unknown durations pass through. */
export function clampToDuration(positionSec: number, durationSec: number | undefined): number {
  if (!durationSec || durationSec <= 0 || !Number.isFinite(durationSec)) return positionSec;
  return Math.min(positionSec, durationSec);
}

/** 0..1 fraction of the track played. 0 when the duration is unknown. */
export function progressFraction(positionSec: number, durationSec: number | undefined): number {
  if (!durationSec || durationSec <= 0 || !Number.isFinite(positionSec)) return 0;
  return Math.min(1, Math.max(0, positionSec / durationSec));
}

/**
 * Track length for the seek slider and progress line. The track's own
 * duration wins; tracks without one (prepared snapshots taken before the
 * playlist payload carried lengths, server tracks with no duration) fall
 * back to the length RNTP reports for the loaded item. undefined = unknown.
 */
export function effectiveDurationSec(trackSec: number | null | undefined, nativeSec: number | null | undefined): number | undefined {
  if (trackSec && trackSec > 0 && Number.isFinite(trackSec)) return trackSec;
  if (nativeSec && nativeSec > 0 && Number.isFinite(nativeSec)) return nativeSec;
  return undefined;
}

/**
 * A paused track with no stored length (restored queue, snapshot prepared
 * before lengths existed) still needs ticks until RNTP finishes preparing it
 * and reports one, or the slider stays at 0:00. Only when the audio is here.
 */
export function awaitingNativeLength(
  audioHere: boolean,
  trackSec: number | null | undefined,
  nativeSec: number | null | undefined,
): boolean {
  return audioHere && !(trackSec && trackSec > 0) && !(nativeSec && nativeSec > 0);
}
