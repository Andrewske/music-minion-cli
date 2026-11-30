/**
 * RNTP playback session (index.js, registerPlaybackSession): player setup and
 * remote handlers for lockscreen / headset / notification next and previous.
 *
 * Local mode: the press goes to the local driver (one path with the UI
 * buttons and native events). Server mode: performDefault() keeps today's
 * native behaviour exactly.
 */
import TrackPlayer from '@rntp/player';
import type { RemoteCommand } from '@rntp/player';
import { setupPlayerOnce } from './playerSetup';
import { initLocalPlayer, localDeps, localOwnsPlayback } from '../stores/localPlayer';
import { localNext, localPrev } from '../features/local-player/localDriver';
import type { LocalDriverDeps } from '../features/local-player/localDriver';

let started = false;

const localOr = (action: (deps: LocalDriverDeps) => Promise<void>) =>
  (command: RemoteCommand): Promise<void> => {
    if (!localOwnsPlayback()) {
      command.performDefault();
      return Promise.resolve();
    }
    return action(localDeps);
  };

export function startPlaybackSession(): void {
  if (started) return;
  started = true;
  setupPlayerOnce();
  TrackPlayer.registerRemoteHandlers({ next: localOr(localNext), previous: localOr(localPrev) });
  // Headless start: restore the local queue so the handlers have something to drive.
  void initLocalPlayer();
}
