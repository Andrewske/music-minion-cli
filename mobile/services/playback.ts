/**
 * Background (headless) event handler — registered in index.js via
 * TrackPlayer.registerBackgroundEventHandler. On Android RNTP routes events
 * here ONLY while the app is backgrounded (foregrounded events go to the
 * addEventListener listeners instead), so this must stay registered for
 * lockscreen/background playback to keep advancing.
 *
 * RNTP 5.13 normalizes the headless payload to `{ type, ...payload }` before
 * calling this. (5.0.0 passed the raw `{ event, payload }` bundle, so
 * `event.type` was undefined and background Ended/Error were dropped.)
 * Awaiting keeps RNTP's wakelock held until the advance request settles.
 *
 * All actual end/error logic lives in playbackEvents.ts (shared with the
 * foreground listeners) — see that module for the dedupe rationale.
 */
import type { BackgroundEvent } from '@rntp/player';
import { handlePlaybackEvent } from './playbackEvents';

module.exports = async function (event: BackgroundEvent): Promise<void> {
  await handlePlaybackEvent(event);
};
