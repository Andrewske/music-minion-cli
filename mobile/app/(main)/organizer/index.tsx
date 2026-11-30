/**
 * Playlist Organizer — playlist picker.
 * Select a playlist to start/resume a bucket session (shared PlaylistPicker).
 * The last opened session gets a "Resume" shortcut above the list.
 */
import type { ReactNode } from 'react';
import { View, Text, Pressable, StyleSheet, FlatList } from 'react-native';
import { ChevronRight } from 'lucide-react-native';
import { ScreenHeader } from '../../../components/ScreenHeader';
import { PlaylistPicker } from '../../../components/PlaylistPicker';
import { router } from 'expo-router';
import { useQuery, useMutation } from '@tanstack/react-query';
import { getPlaylistsByLibrary, createOrResumeSession } from '@music-minion/shared';
import type { Playlist } from '@music-minion/shared';
import Toast from 'react-native-toast-message';
import { useOrganizerStore } from '../../../stores/organizerStore';
import type { ActiveOrganizerSession } from '../../../stores/organizerStore';
import { organizeSubtitle, selectOrganizablePlaylists } from '../../../features/organizer/organizerState';
import { isApiReachable } from '../../../features/offline/connectivity/connectivity';
import { preparedSessionRows, type PreparedSessionRow } from '../../../features/offline/organizer/prepareSessionRows';
import { formatIndexedAgo } from '../../../features/local-library/format';
import { useConnectivityStore, useOrganizerSnapshotStore } from '../../../stores/offlineStores';

/** Open a session. The [sessionId] screen is single-instance (see _layout), so this never stacks. */
function openSession(active: ActiveOrganizerSession): void {
  router.push({
    pathname: '/organizer/[sessionId]',
    params: {
      sessionId: active.sessionId,
      playlistId: String(active.playlistId),
      playlistName: active.playlistName,
    },
  });
}

export default function OrganizerPickerScreen(): React.JSX.Element {
  const reachable = useConnectivityStore(isApiReachable);
  return reachable ? <OnlinePicker /> : <OfflinePicker />;
}

/** Offline: only prepared sessions can open (session create/resume needs the server). */
function OfflinePicker(): React.JSX.Element {
  const index = useOrganizerSnapshotStore((s) => s.index);
  const setActiveSession = useOrganizerStore((s) => s.setActiveSession);
  const rows = preparedSessionRows(index);
  const open = (row: PreparedSessionRow): void => {
    const active = { sessionId: row.sessionId, playlistId: row.playlistId, playlistName: row.playlistName };
    setActiveSession(active);
    openSession(active);
  };
  return (
    <OrganizeFrame>
      <Text testID="organizer-offline-note" className="text-text-secondary text-sm px-4 pb-2">
        Offline: prepared sessions only. Assign and unassign sync when the server is back.
      </Text>
      <FlatList
        data={rows}
        keyExtractor={(r) => r.sessionId}
        renderItem={({ item }) => <PreparedSessionItem row={item} onPress={() => open(item)} />}
        ListEmptyComponent={<Text className="text-text-secondary text-center mt-8 px-8">No prepared sessions. Pick some under Settings › Prepare offline while connected.</Text>}
      />
    </OrganizeFrame>
  );
}

function PreparedSessionItem({ row, onPress }: { row: PreparedSessionRow; onPress: () => void }): React.JSX.Element {
  return (
    <Pressable testID="organizer-prepared-session" accessibilityRole="button" onPress={onPress} className="flex-row items-center px-4 py-3 border-b border-surface">
      <View className="flex-1 pr-3">
        <Text className="text-text-primary" numberOfLines={1}>{row.playlistName}</Text>
        <Text className="text-text-secondary text-xs mt-0.5" numberOfLines={1}>
          {row.name ?? 'Session'} · {row.status === 'active' ? '' : `${row.status} (read only) · `}prepared {formatIndexedAgo(row.fetchedAt, Date.now())}
        </Text>
      </View>
      <ChevronRight size={20} color="#9E9E9E" />
    </Pressable>
  );
}

function OnlinePicker(): React.JSX.Element {
  const { data: playlists, isLoading, error } = useQuery({
    queryKey: ['playlists', 'local'],
    queryFn: () => getPlaylistsByLibrary('local'),
  });

  const activeSession = useOrganizerStore((s) => s.activeSession);
  const setActiveSession = useOrganizerStore((s) => s.setActiveSession);

  const startSession = useMutation({
    mutationFn: (playlist: Playlist) => createOrResumeSession(playlist.id),
    onSuccess: (session, playlist) => {
      const active = { sessionId: session.id, playlistId: playlist.id, playlistName: playlist.name };
      setActiveSession(active);
      openSession(active);
    },
    onError: (err) => {
      Toast.show({
        type: 'error',
        text1: 'Failed to start session',
        text2: err instanceof Error ? err.message : 'Try again',
      });
    },
  });

  return (
    <OrganizeFrame>
      <PlaylistPicker
        playlists={selectOrganizablePlaylists(playlists)}
        isLoading={isLoading}
        error={error}
        searchPlaceholder="Find a playlist to organize"
        subtitle={organizeSubtitle}
        onSelect={(playlist) => startSession.mutate(playlist)}
        busyId={startSession.isPending ? (startSession.variables?.id ?? null) : null}
        emptyText="No playlists yet. Create one in the web app."
        optionTestID="organizer-playlist-option"
        header={activeSession ? <ResumeCard session={activeSession} /> : null}
      />
    </OrganizeFrame>
  );
}

/** Shortcut back into the last opened session. */
function ResumeCard({ session }: { session: ActiveOrganizerSession }): React.JSX.Element {
  return (
    <Pressable
      testID="organizer-resume-btn"
      accessibilityRole="button"
      accessibilityLabel={`Resume ${session.playlistName}`}
      android_ripple={{ color: '#FFFFFF26' }}
      style={styles.resume}
      onPress={() => openSession(session)}
    >
      <View style={styles.resumeText}>
        <Text style={styles.resumeLabel}>Resume</Text>
        <Text style={styles.resumeName} numberOfLines={1}>{session.playlistName}</Text>
      </View>
      <ChevronRight size={22} color="#FFFFFF" />
    </Pressable>
  );
}

function OrganizeFrame({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Organize" />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  resume: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 64,
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: '#7C4DFF',
    overflow: 'hidden',
  },
  resumeText: { flex: 1, marginRight: 12 },
  resumeLabel: { color: '#FFFFFFCC', fontSize: 12, fontWeight: '500' },
  resumeName: { color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginTop: 1 },
});
