/**
 * A prepared playlist's tracks, read from its snapshot. On-device tracks play
 * on the local player (works with no server); the rest are greyed out.
 */
import type { ReactElement } from 'react';
import { ActivityIndicator, FlatList, Pressable, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Play, Shuffle, type LucideIcon } from 'lucide-react-native';
import { ScreenHeader } from '../../components/ScreenHeader';
import { TrackRow } from '../../components/tracks/TrackRow';
import { trackRowSubtitle } from '../../features/home/trackRow';
import type { PlayMode, PreparedTrackRow } from '../../features/offline/prepared-playlists/preparedPlaylists';
import { usePreparedPlaylist } from '../../hooks/usePreparedPlaylist';
import { usePlayerView } from '../../components/player/usePlayerView';
import { VIEW } from '../../features/local-player/facade';
import { useSnapshotStore } from '../../stores/offlineStores';

function ActionButton({ icon: Icon, label, onPress, disabled, testID }: { icon: LucideIcon; label: string; onPress: () => void; disabled: boolean; testID: string }): ReactElement {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      className={`flex-1 flex-row items-center justify-center gap-2 py-3 rounded-lg ${disabled ? 'bg-surface opacity-50' : 'bg-primary'}`}
    >
      <Icon size={18} color="#FFFFFF" />
      <Text className="text-white font-semibold">{label}</Text>
    </Pressable>
  );
}

function Actions({ playable, total, onPlay }: { playable: number; total: number; onPlay: (mode: PlayMode) => void }): ReactElement {
  return (
    <View className="px-4 pb-3">
      <Text testID="prepared-on-device" className="text-text-secondary text-sm mb-3">{playable} of {total} on device</Text>
      <View className="flex-row gap-3">
        <ActionButton icon={Play} label="Play" onPress={() => onPlay('inOrder')} disabled={playable === 0} testID="prepared-play" />
        <ActionButton icon={Shuffle} label="Shuffle" onPress={() => onPlay('shuffle')} disabled={playable === 0} testID="prepared-shuffle" />
      </View>
    </View>
  );
}

function Row({ row, playingId, onPress }: { row: PreparedTrackRow; playingId: number | null; onPress: (id: number) => void }): ReactElement {
  const { track, onDevice } = row;
  return (
    <View style={{ opacity: onDevice ? 1 : 0.4 }}>
      <TrackRow
        testID={onDevice ? 'prepared-track' : 'prepared-track-missing'}
        artworkId={track.id}
        title={track.title}
        subtitle={trackRowSubtitle(track)}
        isPlaying={playingId === track.id}
        onDevice={onDevice}
        onPress={onDevice ? () => onPress(track.id) : undefined}
      />
    </View>
  );
}

function Status({ state }: { state: 'loading' | 'missing' | 'ready' }): ReactElement | null {
  if (state === 'loading') return <ActivityIndicator color="#7C4DFF" className="my-8" />;
  if (state === 'missing') return <Text className="text-text-secondary text-center px-8 py-12">The snapshot for this playlist is missing. Refresh it in Prepare offline while online.</Text>;
  return null;
}

export default function PreparedPlaylistScreen(): ReactElement {
  const { id } = useLocalSearchParams<{ id: string }>();
  const playlistId = Number(id);
  const name = useSnapshotStore((s) => s.index.meta[String(playlistId)]?.name ?? 'Playlist');
  const view = usePreparedPlaylist(playlistId);
  const playingId = usePlayerView(VIEW.track)?.id ?? null;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={name} subtitle="Prepared offline" onBack={() => router.navigate('/')} backTestID="prepared-back" />
      {view.state === 'ready' ? <Actions playable={view.playableCount} total={view.rows.length} onPlay={view.play} /> : <Status state={view.state} />}
      <FlatList
        data={view.rows}
        keyExtractor={(r) => String(r.track.id)}
        initialNumToRender={20}
        maxToRenderPerBatch={10}
        windowSize={10}
        renderItem={({ item }) => <Row row={item} playingId={playingId} onPress={view.playFrom} />}
        contentContainerStyle={{ paddingBottom: 96 }}
      />
    </View>
  );
}
