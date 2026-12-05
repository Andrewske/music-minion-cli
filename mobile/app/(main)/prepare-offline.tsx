/**
 * Prepare offline (reached from Settings): pick the playlists whose track
 * lists and comparison snapshots are kept on the phone, and the organizer
 * sessions kept for offline assign/unassign; see how many tracks have a
 * local file, snapshot age, and refresh now.
 */
import type { ReactElement } from 'react';
import { ActivityIndicator, FlatList, Pressable, Switch, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react-native';
import { getPlaylistsByLibrary } from '@music-minion/shared';
import { HeaderIconButton, ScreenHeader } from '../../components/ScreenHeader';
import { isApiReachable } from '../../features/offline/connectivity/connectivity';
import { prepareRows, type PrepareRow } from '../../features/offline/snapshots/prepareRows';
import { onDeviceCount, type PlaylistSummary } from '../../features/offline/snapshots/snapshots';
import { formatIndexedAgo } from '../../features/local-library/format';
import { useLocalLibraryStore } from '../../stores/localLibraryStore';
import { useConnectivityStore, useOrganizerSnapshotStore, useSnapshotStore } from '../../stores/offlineStores';
import { PrepareSessionsSection } from '../../components/settings/PrepareSessionsSection';

const NO_PLAYLISTS: readonly PlaylistSummary[] = [];

function RowDetail({ row }: { row: PrepareRow }): ReactElement | null {
  const lookup = useLocalLibraryStore((s) => s.lookup);
  useLocalLibraryStore((s) => s.index); // re-render when the index changes
  if (row.error) return <Text className="text-error text-xs mt-0.5">{row.error}</Text>;
  if (!row.meta) return row.selected ? <Text className="text-text-secondary text-xs mt-0.5">Not fetched yet</Text> : null;
  const total = row.meta.relpaths.length;
  const local = onDeviceCount(row.meta.relpaths, lookup);
  return (
    <Text className="text-text-secondary text-xs mt-0.5">
      {local} of {total} on device · updated {formatIndexedAgo(row.meta.fetchedAt, Date.now())}
    </Text>
  );
}

function PlaylistRow({ row, onToggle }: { row: PrepareRow; onToggle: (id: number) => void }): ReactElement {
  return (
    <Pressable testID={`prepare-row-${row.id}`} onPress={() => onToggle(row.id)} className="flex-row items-center px-4 py-3 border-b border-surface">
      <View className="flex-1 pr-3">
        <Text className="text-text-primary" numberOfLines={1}>{row.name}</Text>
        <RowDetail row={row} />
      </View>
      <Switch value={row.selected} onValueChange={() => onToggle(row.id)} trackColor={{ true: '#7C4DFF', false: '#3A3A3A' }} thumbColor="#E0E0E0" />
    </Pressable>
  );
}

function Banner({ reachable, refreshing, lastError }: { reachable: boolean; refreshing: boolean; lastError: string | null }): ReactElement | null {
  if (refreshing) return <ActivityIndicator color="#7C4DFF" className="my-3" />;
  if (lastError) return <Text className="text-error text-sm px-4 py-2">{lastError}</Text>;
  if (!reachable) return <Text className="text-text-secondary text-sm px-4 py-2">Offline: showing prepared playlists. Changes to the selection fetch once the server is back.</Text>;
  return null;
}

export default function PrepareOfflineScreen(): ReactElement {
  const reachable = useConnectivityStore(isApiReachable);
  const { index, errors, refreshing, lastError, refresh, toggle } = useSnapshotStore();
  const { data } = useQuery({ queryKey: ['playlists', 'local'], queryFn: () => getPlaylistsByLibrary('local') });
  const playlists = data ?? NO_PLAYLISTS;
  const rows = prepareRows(playlists, index, errors);
  const sessionsRefreshing = useOrganizerSnapshotStore((s) => s.refreshing);
  const sessionsError = useOrganizerSnapshotStore((s) => s.lastError);
  const refreshAll = (): void => {
    void refresh();
    void useOrganizerSnapshotStore.getState().refresh();
  };
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title="Prepare offline"
        onBack={() => router.navigate('/settings')}
        right={<HeaderIconButton icon={RefreshCw} label="Refresh now" onPress={refreshAll} disabled={!reachable || refreshing || sessionsRefreshing} testID="prepare-refresh" />}
      />
      <Banner reachable={reachable} refreshing={refreshing || sessionsRefreshing} lastError={lastError ?? sessionsError} />
      <FlatList
        data={rows}
        keyExtractor={(r) => String(r.id)}
        renderItem={({ item }) => <PlaylistRow row={item} onToggle={(id) => void toggle(id, playlists)} />}
        ListHeaderComponent={<Text className="text-text-primary font-bold px-4 py-2">Playlists</Text>}
        ListFooterComponent={<PrepareSessionsSection reachable={reachable} />}
        contentContainerStyle={{ paddingBottom: 80 }}
      />
    </View>
  );
}
