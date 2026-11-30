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
