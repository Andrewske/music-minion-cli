/**
 * RNTP playback session (index.js, registerPlaybackSession): player setup and
 * remote handlers for lockscreen / headset / notification next and previous.
 *
 * Local mode: the press goes to the local driver (one path with the UI
 * buttons and native events). Server mode: performDefault() keeps today's
 * native behaviour exactly, except play/pause, which also go through the
 * store's pause/resume so the UI and the server follow a media-key press
 * (features/local-player/serverRemote.ts). Either way the press waits for the local restore
 * (routeByOwner): right after a headless boot the in-memory owner is still
 * the default 'server' while the persisted owner may be local.
 */
import TrackPlayer from '@rntp/player';
import type { RemoteCommand } from '@rntp/player';
import { setupPlayerOnce } from './playerSetup';
import { initLocalPlayer, localDeps, routeByOwner } from '../stores/localPlayer';
import { localNext, localPrev } from '../features/local-player/localDriver';
import type { LocalDriverDeps } from '../features/local-player/localDriver';
import { handleServerRemote } from '../features/local-player/serverRemote';
import type { RemotePlayPause } from '../features/local-player/serverRemote';
import { usePlayerStore } from '../stores/playerStore';

let started = false;

const localOr = (action: (deps: LocalDriverDeps) => Promise<void>) =>
  (command: RemoteCommand): Promise<void> =>
    routeByOwner(() => action(localDeps), async () => { command.performDefault(); });

// Local mode keeps the native play/pause: the local driver follows RNTP's
// IsPlayingChanged events.
const playPause = (which: RemotePlayPause) =>
  (command: RemoteCommand): Promise<void> =>
    routeByOwner(async () => { command.performDefault(); }, () => handleServerRemote(which, command, usePlayerStore));

export function startPlaybackSession(): void {
  if (started) return;
  started = true;
  setupPlayerOnce();
  TrackPlayer.registerRemoteHandlers({
    next: localOr(localNext),
    previous: localOr(localPrev),
    play: playPause('play'),
    pause: playPause('pause'),
  });
  // Headless start: restore the local queue so the handlers have something to drive.
  void initLocalPlayer();
}
