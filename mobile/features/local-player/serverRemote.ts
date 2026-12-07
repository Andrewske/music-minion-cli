/**
 * Server-mode play/pause from a media key (headset, lockscreen, notification,
 * `adb shell input keyevent KEYCODE_MEDIA_PAUSE`).
 *
 * Media3 used to apply the press natively and nothing told the store: the app
 * kept showing Pause and the server still thought the track was playing. The
 * press now runs natively at once (performDefault, so the audio reacts with no
 * network round trip) and then goes through the store's pause/resume, which
 * POSTs to the server. No loop: the store flips isPlaying optimistically, the
 * server driver's pause/play on RNTP is then a no-op, and the server's
 * broadcast matches the store.
 */
import type { PlayerStore } from '@music-minion/shared';

export type RemotePlayPause = 'play' | 'pause';

export type ServerRemoteState = Pick<PlayerStore, 'isThisDeviceActive' | 'isPlaying' | 'currentTrack'>;

/**
 * Which store action a press maps to. null = native only: the phone isn't the
 * playing device (a media key must not pause another device), or the store
 * already agrees with the press.
 */
export const serverRemoteIntent = (command: RemotePlayPause, state: ServerRemoteState): 'pause' | 'resume' | null => {
  if (!state.isThisDeviceActive || !state.currentTrack) return null;
  if (command === 'pause') return state.isPlaying ? 'pause' : null;
  return state.isPlaying ? null : 'resume';
};

export interface ServerRemotePort {
  getState: () => ServerRemoteState & Pick<PlayerStore, 'pause' | 'resume'>;
}

export async function handleServerRemote(
  command: RemotePlayPause,
  press: { performDefault: () => void },
  store: ServerRemotePort,
): Promise<void> {
  const state = store.getState();
  const intent = serverRemoteIntent(command, state);
  press.performDefault();
  if (intent === 'pause') await state.pause();
  else if (intent === 'resume') await state.resume();
}
