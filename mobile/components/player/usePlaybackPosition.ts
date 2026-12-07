/**
 * Current track position in seconds, whichever device is playing.
 *
 * LEAF USE ONLY: this hook re-renders its caller once a second while a track
 * plays. Call it from the small components that draw position (the mini bar's
 * progress line, the full player's seek slider), never from a screen root.
 *
 * This device: polls RNTP at 1Hz (the time text only shows whole seconds).
 * State is a plain number, so a poll that reads the same value (paused)
 * doesn't re-render. Another device: RNTP is idle, so derive it from the
 * synced store clock on the same 1Hz tick. Both are clamped to the current
 * track's duration: the remote value is an extrapolation and runs on forever
 * if the playing device goes quiet.
 *
 * Also returns the track length: the track's own duration, else the length
 * RNTP reports when the audio plays here (tracks without a duration would
 * otherwise show 0:00 and pin the slider at the end).
 */
import { useEffect, useState } from 'react';
import TrackPlayer from '@rntp/player';
import { usePlayerStore, getCurrentPosition } from '../../stores/playerStore';
import { awaitingNativeLength, effectiveDurationSec, playbackPositionSec, readsStoreClock } from '../../features/player/progress';
import { useLocalPlayerStore } from '../../stores/localPlayer';
import { currentTrack } from '../../features/offline/local-queue/localQueue';
import { usePlayerView } from './usePlayerView';
import { VIEW } from '../../features/local-player/facade';

const TICK_MS = 1000;

/** Local mode: the audio is always here, so RNTP is the only clock. */
function readLocalPositionSec(): number {
  const duration = currentTrack(useLocalPlayerStore.getState().queue)?.duration;
  const pos = TrackPlayer.getProgress().position;
  return duration ? Math.min(pos, duration) : pos;
}

function readPositionSec(): number {
  if (useLocalPlayerStore.getState().ownership.owner === 'local') return readLocalPositionSec();
  const state = usePlayerStore.getState();
  const useStore = readsStoreClock(state.isThisDeviceActive, Date.now() - state.lastSeekAt);
  return playbackPositionSec({
    isThisDeviceActive: !useStore,
    localPositionSec: useStore ? 0 : TrackPlayer.getProgress().position,
    remotePositionMs: getCurrentPosition(state),
    durationSec: state.currentTrack?.duration,
  });
}

/** RNTP's length for the loaded item, only when the audio plays here. */
function readNativeDurationSec(): number {
  const local = useLocalPlayerStore.getState().ownership.owner === 'local';
  if (!local && !usePlayerStore.getState().isThisDeviceActive) return 0;
  return TrackPlayer.getProgress().duration;
}

export interface PlaybackClock {
  positionSec: number;
  /** undefined = unknown length. */
  durationSec: number | undefined;
}

export function usePlaybackPosition(): PlaybackClock {
  const trackDurationSec = usePlayerView(VIEW.track)?.duration;
  const isThisDeviceActive = usePlayerView(VIEW.isThisDeviceActive);
  const isPlaying = usePlayerView(VIEW.isPlaying);
  const trackId = usePlayerView(VIEW.track)?.id;
  const generation = useLocalPlayerStore((s) => s.ownership.generation);
  const lastSeekAt = usePlayerStore((s) => s.lastSeekAt);
  const [position, setPosition] = useState(readPositionSec);
  const [nativeDurationSec, setNativeDurationSec] = useState(readNativeDurationSec);
  const awaitingLength = awaitingNativeLength(isThisDeviceActive, trackDurationSec, nativeDurationSec);

  useEffect(() => {
    // Re-read now on track change, seek, pause/resume or device switch,
    // then tick while playing. setState bails out when the value is equal.
    const read = (): void => {
      setPosition(readPositionSec());
      setNativeDurationSec(readNativeDurationSec());
    };
    read();
    if (!isPlaying && !awaitingLength) return;
    const timer = setInterval(read, TICK_MS);
    return () => clearInterval(timer);
  }, [isThisDeviceActive, isPlaying, trackId, lastSeekAt, generation, awaitingLength]);

  return { positionSec: position, durationSec: effectiveDurationSec(trackDurationSec, nativeDurationSec) };
}
