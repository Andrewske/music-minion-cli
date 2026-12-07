/**
 * Tap-to-play for comparison cards.
 * Mirrors web ComparisonView.handleTrackTap: tapping the current track
 * toggles pause/resume; tapping the other track plays it with a
 * 'comparison' context whose queue is just the current pair.
 * When a vote loads the next pair while an old-pair track is playing,
 * track A of the new pair starts automatically.
 *
 * Online sessions drive the server player store. Offline sessions pass
 * `local` and play on-device files through the local player, never the
 * server player, even if the API comes back mid-session.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { ComparisonPair, Track, TrackInfo } from '@music-minion/shared';
import { usePlayerStore } from '../stores/playerStore';
import { localTransport, playTracksLocally, useLocalPlayerStore } from '../stores/localPlayer';
import { currentTrack } from '../features/offline/local-queue/localQueue';
import {
  buildComparisonContext,
  getCardPlayState,
  shouldAutoPlayNextPair,
  type CardPlayState,
} from '../features/comparison/comparisonState';

interface ComparisonPlayback {
  playStateFor: (trackId: number) => CardPlayState;
  toggle: (track: TrackInfo) => void;
  /** Audio is routed to another connected device, not this phone. */
  playingElsewhere: boolean;
}

export interface LocalComparisonPlayback {
  /** Playable track (with library_relpath) for a card. */
  readonly toTrack: (t: TrackInfo) => Track;
}

const toServerTrack = (t: TrackInfo): Track => ({
  id: t.id,
  title: t.title,
  artist: t.artist,
  album: t.album,
  duration: t.duration,
});

interface PlayerView {
  readonly currentTrackId: number | null;
  readonly isPlaying: boolean;
}

/** What the comparison cards need from whichever player owns this session. */
interface PairPlayer {
  readonly view: () => PlayerView;
  readonly play: (track: TrackInfo, pair: ComparisonPair) => void;
  readonly pause: () => void;
  readonly resume: () => void;
}

const localView = (): PlayerView => {
  const s = useLocalPlayerStore.getState();
  const owns = s.ownership.owner === 'local';
  return { currentTrackId: owns ? (currentTrack(s.queue)?.id ?? null) : null, isPlaying: owns && s.isPlaying };
};

const serverPlayer: PairPlayer = {
  view: () => {
    const s = usePlayerStore.getState();
    return { currentTrackId: s.currentTrack?.id ?? null, isPlaying: s.isPlaying };
  },
  play: (track, pair) => void usePlayerStore.getState().play(toServerTrack(track), buildComparisonContext(pair)),
  pause: () => void usePlayerStore.getState().pause(),
  resume: () => void usePlayerStore.getState().resume(),
};

const localPlayer = ({ toTrack }: LocalComparisonPlayback): PairPlayer => ({
  view: localView,
  play: (track, pair) =>
    void playTracksLocally(toTrack(track), buildComparisonContext(pair), [toTrack(pair.track_a), toTrack(pair.track_b)]),
  pause: localTransport.pause,
  resume: localTransport.play,
});

/** Auto-play new track A when the pair changes mid-playback of the old pair. */
function useAutoPlayOnPairChange(pair: ComparisonPair, player: PairPlayer): void {
  const prevPairRef = useRef<ComparisonPair>(pair);

  useEffect(() => {
    const prevPair = prevPairRef.current;
    prevPairRef.current = pair;
    if (prevPair === pair) return;
    const { currentTrackId, isPlaying } = player.view();
    if (!shouldAutoPlayNextPair(prevPair, pair, currentTrackId, isPlaying)) return;
    player.play(pair.track_a, pair);
  }, [pair, player]);
}

/** Subscribes to both stores (hooks can't be conditional) and reads the owning one. */
function usePlayerView(local: boolean): PlayerView & { playingElsewhere: boolean } {
  const serverTrackId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const serverPlaying = usePlayerStore((s) => s.isPlaying);
  const elsewhere = usePlayerStore((s) => s.activeDeviceId != null && !s.isThisDeviceActive);
  const localTrackId = useLocalPlayerStore((s) => (s.ownership.owner === 'local' ? (currentTrack(s.queue)?.id ?? null) : null));
  const localPlaying = useLocalPlayerStore((s) => s.ownership.owner === 'local' && s.isPlaying);
  if (local) return { currentTrackId: localTrackId, isPlaying: localPlaying, playingElsewhere: false };
  return { currentTrackId: serverTrackId, isPlaying: serverPlaying, playingElsewhere: elsewhere };
}

export function useComparisonPlayback(pair: ComparisonPair, local?: LocalComparisonPlayback): ComparisonPlayback {
  const toTrack = local?.toTrack;
  const active = useMemo((): PairPlayer => (toTrack ? localPlayer({ toTrack }) : serverPlayer), [toTrack]);
  const { currentTrackId, isPlaying, playingElsewhere } = usePlayerView(toTrack !== undefined);
  useAutoPlayOnPairChange(pair, active);

  const playStateFor = useCallback(
    (trackId: number): CardPlayState => getCardPlayState(trackId, currentTrackId, isPlaying),
    [currentTrackId, isPlaying],
  );

  const toggle = useCallback(
    (track: TrackInfo): void => {
      if (currentTrackId !== track.id) {
        active.play(track, pair);
        return;
      }
      if (isPlaying) active.pause();
      else active.resume();
    },
    [currentTrackId, isPlaying, pair, active],
  );

  return { playStateFor, toggle, playingElsewhere };
}
