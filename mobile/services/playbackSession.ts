/**
 * RNTP playback session (index.js, registerPlaybackSession): player setup and
 * remote handlers for lockscreen / headset / notification next and previous.
 *
 * Local mode: the press goes to the local driver (one path with the UI
 * buttons and native events). Server mode: performDefault() keeps today's
 * native behaviour exactly. Either way the press waits for the local restore
 * (routeByOwner): right after a headless boot the in-memory owner is still
 * the default 'server' while the persisted owner may be local.
 */
import TrackPlayer from '@rntp/player';
import type { RemoteCommand } from '@rntp/player';
import { setupPlayerOnce } from './playerSetup';
import { initLocalPlayer, localDeps, routeByOwner } from '../stores/localPlayer';
import { localNext, localPrev } from '../features/local-player/localDriver';
import type { LocalDriverDeps } from '../features/local-player/localDriver';

let started = false;

const localOr = (action: (deps: LocalDriverDeps) => Promise<void>) =>
  (command: RemoteCommand): Promise<void> =>
    routeByOwner(() => action(localDeps), async () => { command.performDefault(); });

export function startPlaybackSession(): void {
  if (started) return;
  started = true;
  setupPlayerOnce();
  TrackPlayer.registerRemoteHandlers({ next: localOr(localNext), previous: localOr(localPrev) });
  // Headless start: restore the local queue so the handlers have something to drive.
  void initLocalPlayer();
}
