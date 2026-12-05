/**
 * Offline Home: the prepared playlists ("x of y on device · prepared 3h ago").
 * Tapping one opens its track list.
 */
import { useMemo, type ReactElement } from 'react';
import { ActivityIndicator, FlatList, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { ChevronRight, CloudOff, ListMusic } from 'lucide-react-native';
import { offlinePickerSubtitle, type OfflinePickerPlaylist } from '../../features/comparison/comparisonMode';
import { preparedPlaylistRows } from '../../features/offline/prepared-playlists/preparedPlaylists';
import { useLocalLibraryStore } from '../../stores/localLibraryStore';
import { useSnapshotStore } from '../../stores/offlineStores';

export const openPreparedPlaylist = (id: number): void => {
  router.push({ pathname: '/prepared-playlist', params: { id: String(id) } });
};

export function usePreparedPlaylistRows(): { rows: OfflinePickerPlaylist[]; hydrated: boolean } {
  const index = useSnapshotStore((s) => s.index);
  const hydrated = useSnapshotStore((s) => s.hydrated);
  const lookup = useLocalLibraryStore((s) => s.lookup);
  const libraryIndex = useLocalLibraryStore((s) => s.index); // lookup is stable; recount when the index changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => preparedPlaylistRows(index, lookup), [index, lookup, libraryIndex]);
  return { rows, hydrated };
}

function PreparedRow({ row }: { row: OfflinePickerPlaylist }): ReactElement {
  return (
    <Pressable
      testID={`prepared-playlist-${row.id}`}
      onPress={() => openPreparedPlaylist(row.id)}
      android_ripple={{ color: '#FFFFFF14' }}
      accessibilityRole="button"
      className="flex-row items-center px-4 py-3 gap-3"
    >
      <ListMusic size={20} color="#9E9E9E" />
      <View className="flex-1">
        <Text className="text-text-primary text-base" numberOfLines={1}>{row.name}</Text>
        <Text className="text-text-secondary text-xs mt-0.5">{offlinePickerSubtitle(row, Date.now())}</Text>
      </View>
      <ChevronRight size={18} color="#6B6B6B" />
    </Pressable>
  );
}

function Empty({ hydrated }: { hydrated: boolean }): ReactElement {
  if (!hydrated) return <ActivityIndicator color="#7C4DFF" className="my-8" />;
  return (
    <Text testID="prepared-playlists-empty" className="text-text-secondary text-base text-center px-8 py-12">
      No playlists prepared for offline.{'\n'}Prepare some in Settings › Prepare offline while online.
    </Text>
  );
}

export function PreparedPlaylistsList(): ReactElement {
  const { rows, hydrated } = usePreparedPlaylistRows();
  return (
    <FlatList
      testID="prepared-playlists"
      data={rows}
      keyExtractor={(r) => String(r.id)}
      renderItem={({ item }) => <PreparedRow row={item} />}
      ListHeaderComponent={
        <View className="flex-row items-center px-4 py-2 gap-2">
          <CloudOff size={16} color="#9E9E9E" />
          <Text className="text-text-secondary text-sm">Offline · Prepared playlists</Text>
        </View>
      }
      ListEmptyComponent={<Empty hydrated={hydrated} />}
      contentContainerStyle={{ paddingBottom: 96 }}
    />
  );
}

/** Online Home: one compact row into the same list. Hidden when nothing is prepared. */
export function AvailableOfflineRow({ onPress }: { onPress: () => void }): ReactElement | null {
  const { rows } = usePreparedPlaylistRows();
  if (rows.length === 0) return null;
  return (
    <Pressable testID="home-available-offline" onPress={onPress} accessibilityRole="button" className="flex-row items-center px-4 py-2 gap-2">
      <CloudOff size={14} color="#9E9E9E" />
      <Text className="text-text-secondary text-sm flex-1">
        Available offline · {rows.length} playlist{rows.length === 1 ? '' : 's'}
      </Text>
      <ChevronRight size={16} color="#6B6B6B" />
    </Pressable>
  );
}
