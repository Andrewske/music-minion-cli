/**
 * RNTP setup, shared by the playback session (index.js, also runs on a
 * headless start) and the playback engine. Idempotent.
 */
import TrackPlayer, { PlayerCommand } from '@rntp/player';

let isSetup = false;

export function isPlayerSetup(): boolean {
  return isSetup;
}

export function setupPlayerOnce(): void {
  if (isSetup) return;
  try {
    TrackPlayer.setupPlayer({
      contentType: 'music',
      // RNTP 5.1+ defaults this to true: ICY/ID3 stream tags overwrite the
      // media item's title/artist on the lockscreen. Our DB metadata is the
      // cleaned source of truth, so keep 5.0's behaviour.
      autoUpdateMetadataFromStream: false,
      // cacheMaxSizeBytes stays unset: when set, 5.13 routes every non-live
      // item (local files included) through CacheDataSource.
      // Native PlaybackProgressUpdated every 5 s, delivered to the headless
      // handler too: the local player's position + play checkpoints keep
      // running while JS timers are frozen in the background.
      progressSync: { intervalSeconds: 5 },
      // Boot JS headlessly when the playback service has no JS runtime and a
      // replayable event (transition, ended, progress) arrives, e.g. the app
      // was swiped away while playing. index.js is headless-safe: the app tree
      // loads only when Android runs the 'main' component. Remote presses
      // with no JS are never replayed by RNTP: they fall back to the native
      // action (Media3 next/prev on the native window) and the resulting
      // transition boots JS, which then reconciles (restoreLocal).
      android: { autoStartJs: true },
    });
    TrackPlayer.setCommands({
      capabilities: [PlayerCommand.PlayPause, PlayerCommand.Next, PlayerCommand.Previous, PlayerCommand.Seek, PlayerCommand.Stop],
      handling: 'native',
    });
  } catch {
    // Already set up by an earlier runtime (hot reload): fall through.
  }
  isSetup = true;
}
