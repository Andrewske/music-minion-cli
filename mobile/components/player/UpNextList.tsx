/**
 * Up next: the next tracks in the player queue, numbered by queue position.
 * Tap a row to jump there (POST /player/jump); long-press to play it next.
 * The header carries the queue position (`now-playing-queue-info`, parsed by
 * Maestro flows) and the shuffle toggle, since shuffle reorders this list.
 */
import { memo } from 'react';
import type { ReactElement } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Shuffle } from 'lucide-react-native';
import { upcomingStart } from '@music-minion/shared';
import { usePlayerStore } from '../../stores/playerStore';
import { TrackArtwork } from './TrackArtwork';
import { OnDeviceDot } from '../tracks/TrackRow';
import { useIsOnDevice } from '../../stores/localLibraryStore';
import { queueTrack } from '../../hooks/useTrackActions';
import { queueInfoLabel, upNextSlice } from '../../features/player/upNext';
import { usePlaybackOwner, usePlayerView, useTransport } from './usePlayerView';
import { VIEW } from '../../features/local-player/facade';
import type { UpNextRow } from '../../features/player/upNext';

/** Memoized (no props): re-renders when the queue, cursor or current track changes. */
export const UpNextList = memo(function UpNextList(): ReactElement {
  const queue = usePlayerView(VIEW.queue);
  const queueIndex = usePlayerView(VIEW.queueIndex);
  const serverStart = usePlayerStore(upcomingStart);
  // Local queues keep the current track at the cursor; the server's can be
  // displaced (organizer assignment), so it uses upcomingStart.
  const isLocal = usePlaybackOwner() === 'local';
  const start = isLocal ? queueIndex + 1 : serverStart;
  const { rows, remaining } = upNextSlice(queue, start);
  return (
    <View testID="now-playing-up-next" style={styles.section}>
      <UpNextHeader label={queueInfoLabel(queueIndex, queue.length)} />
      {rows.length === 0 ? <Text style={styles.empty}>Nothing queued after this track.</Text> : null}
      {rows.map((row) => <UpNextItem key={`${row.position}-${row.track.id}`} row={row} />)}
      {remaining > 0 ? <Text style={styles.more}>{remaining} more after these</Text> : null}
    </View>
  );
});

function UpNextHeader({ label }: { label: string }): ReactElement {
  const shuffleEnabled = usePlayerView(VIEW.shuffle);
  const { toggleShuffle } = useTransport();
  const handleShuffle = (): void => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    toggleShuffle();
  };
  return (
    <View style={styles.header}>
      <Text style={styles.heading} accessibilityRole="header">Up next</Text>
      <Text testID="now-playing-queue-info" style={styles.queueInfo}>{label}</Text>
      <Pressable
        testID="now-playing-shuffle"
        accessibilityRole="switch"
        accessibilityLabel="Shuffle"
        accessibilityState={{ checked: shuffleEnabled }}
        onPress={handleShuffle}
        android_ripple={{ color: '#FFFFFF1F', borderless: true, radius: 22 }}
        style={[styles.shuffle, shuffleEnabled && styles.shuffleOn]}
      >
        <Shuffle size={18} color={shuffleEnabled ? '#7C4DFF' : '#9E9E9E'} strokeWidth={2} />
      </Pressable>
    </View>
  );
}

const UpNextItem = memo(function UpNextItem({ row }: { row: UpNextRow }): ReactElement {
  const onDevice = useIsOnDevice(row.track.library_relpath);
  // Jump / play-next act on the server queue: local rows stay read-only.
  const isLocal = usePlaybackOwner() === 'local';
  const jumpTo = usePlayerStore((s) => s.jumpTo);
  const handlePress = (): void => {
    if (isLocal) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    void jumpTo(row.position - 1);
  };
  const handleLongPress = (): void => {
    if (isLocal) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    void queueTrack(row.track, 'next');
  };
  return (
    <Pressable
      testID={`up-next-row-${row.position}`}
      accessibilityRole="button"
      accessibilityLabel={`Play ${row.track.title}`}
      accessibilityHint="Long-press to play it next"
      onPress={handlePress}
      onLongPress={handleLongPress}
      disabled={isLocal}
      android_ripple={{ color: '#FFFFFF14' }}
      style={styles.item}
    >
      <Text style={styles.position}>{row.position}</Text>
      <TrackArtwork trackId={row.track.id} size={40} radius={4} />
      <View style={styles.itemText}>
        <View style={styles.itemTitleLine}>
          {onDevice ? <OnDeviceDot /> : null}
          <Text style={styles.itemTitle} numberOfLines={1}>{row.track.title}</Text>
        </View>
        <Text style={styles.itemArtist} numberOfLines={1}>{row.track.artist ?? 'Unknown Artist'}</Text>
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  section: { width: '100%', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#2A2A2A', paddingTop: 8 },
  header: { flexDirection: 'row', alignItems: 'center', minHeight: 48 },
  heading: { flex: 1, color: '#E0E0E0', fontSize: 16, fontWeight: '600' },
  queueInfo: { color: '#666', fontSize: 12, fontVariant: ['tabular-nums'], marginRight: 8 },
  shuffle: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  shuffleOn: { backgroundColor: '#7C4DFF26' },
  empty: { color: '#666', fontSize: 14, paddingVertical: 12 },
  item: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56 },
  position: { width: 24, color: '#666', fontSize: 12, textAlign: 'right', fontVariant: ['tabular-nums'] },
  itemText: { flex: 1 },
  itemTitleLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  itemTitle: { flexShrink: 1, color: '#E0E0E0', fontSize: 14 },
  itemArtist: { color: '#9E9E9E', fontSize: 12, marginTop: 2 },
  more: { color: '#666', fontSize: 12, paddingVertical: 12, paddingLeft: 36 },
});
