/**
 * Home / Track Browser — search tracks, tap to play.
 * FlatList with performance tuning for large libraries.
 * Offline (API unreachable or manual Offline mode): the prepared playlists
 * instead, since search and the server queue can't load.
 */
import { useState, useCallback, useMemo, useRef } from 'react';
import type { ReactElement } from 'react';
import {
  View,
  Text,
  TextInput,
  FlatList,
  ActivityIndicator,
  Pressable,
} from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { searchTracks } from '@music-minion/shared';
import type { Track } from '@music-minion/shared';
import { usePlayerStore } from '../../stores/playerStore';
import { playFromContext } from '../../stores/localPlayer';
import { X } from 'lucide-react-native';
import { TrackCard } from '../../components/tracks/TrackCard';
import { TrackActionSheet } from '../../components/tracks/TrackActionSheet';
import { useTrackActions } from '../../hooks/useTrackActions';
import { ScreenHeader } from '../../components/ScreenHeader';
import { AvailableOfflineRow, PreparedPlaylistsList } from '../../components/offline/PreparedPlaylistsList';
import { selectHomeView } from '../../features/offline/prepared-playlists/preparedPlaylists';
import { useConnectivityStore } from '../../stores/offlineStores';
import { usePlaybackOwner } from '../../components/player/usePlayerView';
import { feedFrom } from '../../features/home/feedFrom';

export default function HomeScreen(): ReactElement {
  const view = useConnectivityStore(selectHomeView);
  const [showPrepared, setShowPrepared] = useState(false);
  if (view === 'offline') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title="Home" />
        <PreparedPlaylistsList />
      </View>
    );
  }
  if (showPrepared) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title="Available offline" onBack={() => setShowPrepared(false)} />
        <PreparedPlaylistsList />
      </View>
    );
  }
  return <OnlineHome onShowPrepared={() => setShowPrepared(true)} />;
}

function OnlineHome({ onShowPrepared }: { onShowPrepared: () => void }): ReactElement {
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { currentTrack } = usePlayerStore();
  // Play next / Add to queue edit the server queue.
  const owner = usePlaybackOwner();

  const handleSearch = useCallback((text: string) => {
    setSearchQuery(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setDebouncedQuery(text.trim());
    }, 300);
  }, []);

  // Search results
  const { data: searchResults, isLoading: searching } = useQuery({
    queryKey: ['track-search', debouncedQuery],
    queryFn: () => searchTracks(debouncedQuery, 50),
    enabled: debouncedQuery.length >= 2,
    staleTime: 10_000,
  });

  // Queue display when not searching
  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);

  const isSearching = debouncedQuery.length >= 2;
  const displayTracks: Track[] = useMemo(
    () =>
      isSearching
        ? (searchResults?.map((r) => ({
            id: r.id,
            title: r.title,
            artist: r.artist ?? undefined,
            album: r.album ?? undefined,
            library_relpath: r.library_relpath,
          })) ?? [])
        : queue,
    [isSearching, searchResults, queue]
  );

  // Search results and queue rows both play "this row onward" as an explicit
  // id list ('feed' context). The server resolves neither 'search' nor a
  // 'track' context without ids (empty queue → 400 "No tracks in queue").
  // Offline, playFromContext starts the local player on the same tracks.
  // Resolve the row by id, not the index captured when the action sheet
  // opened: a queue update since then may have moved or dropped the track.
  const handlePlayTrack = useCallback((track: Track) => {
    const trackIds = feedFrom(displayTracks, track.id);
    void playFromContext(track, { type: 'feed', track_ids: trackIds, shuffle: false }, displayTracks);
  }, [displayTracks]);
  const actions = useTrackActions(handlePlayTrack);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setDebouncedQuery('');
  }, []);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Home" />
      {/* Search bar */}
      <View className="px-4 pb-3">
        <View className="flex-row items-center bg-surface rounded-lg border border-neutral-700">
          <TextInput
            testID="home-search-input"
            className="flex-1 text-text-primary px-4 py-3 text-base"
            placeholder="Search tracks..."
            placeholderTextColor="#666"
            value={searchQuery}
            onChangeText={handleSearch}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {searchQuery.length > 0 && (
            <Pressable
              className="px-3 py-3"
              onPress={clearSearch}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              hitSlop={8}
            >
              <X size={18} color="#9E9E9E" />
            </Pressable>
          )}
        </View>
      </View>

      {!isSearching && <AvailableOfflineRow onPress={onShowPrepared} />}

      {/* Section header */}
      <View className="px-4 py-2 flex-row justify-between items-center">
        <Text className="text-text-secondary text-sm">
          {isSearching
            ? `${displayTracks.length} results`
            : queue.length > 0
              ? `Queue · ${queueIndex + 1} / ${queue.length}`
              : 'No queue'}
        </Text>
        {searching && <ActivityIndicator size="small" color="#7C4DFF" />}
      </View>

      {/* Track list */}
      <FlatList
        data={displayTracks}
        keyExtractor={(item) => item.id.toString()}
        initialNumToRender={20}
        maxToRenderPerBatch={10}
        windowSize={10}
        renderItem={({ item, index }) => (
          <TrackCard
            testID={index === 0 ? 'track-card' : undefined}
            track={item}
            isPlaying={currentTrack?.id === item.id}
            onPress={() => handlePlayTrack(item)}
            onLongPress={() => actions.open(item, index)}
          />
        )}
        ListEmptyComponent={
          <View className="items-center py-12">
            {isSearching && !searching ? (
              <>
                <Text className="text-text-secondary text-base mb-2">
                  No tracks match your search
                </Text>
                <Pressable onPress={clearSearch}>
                  <Text className="text-primary text-sm">Clear filters</Text>
                </Pressable>
              </>
            ) : !isSearching ? (
              <Text className="text-text-secondary text-base text-center px-8">
                Nothing playing.{'\n'}Search for tracks or start a playlist from Compare.
              </Text>
            ) : null}
          </View>
        }
      />
      <TrackActionSheet
        track={actions.sheetTrack}
        canQueue={currentTrack !== null && owner === 'server'}
        busyKey={actions.busyKey}
        onSelect={actions.select}
        onClose={actions.close}
      />
    </View>
  );
}
