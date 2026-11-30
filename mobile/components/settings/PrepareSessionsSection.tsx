/**
 * Prepare offline › Organizer sessions: pick the sessions kept on the phone
 * for offline assign/unassign. Lists every playlist's active session (read
 * only; nothing is created) plus already-prepared ones.
 */
import type { ReactElement } from 'react';
import { Pressable, Switch, Text, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { listActiveSessions } from '@music-minion/shared';
import type { ActiveSessionSummary } from '@music-minion/shared';
import { formatIndexedAgo } from '../../features/local-library/format';
import { prepareSessionRows, type PrepareSessionRow } from '../../features/offline/organizer/prepareSessionRows';
import { onDeviceCount } from '../../features/offline/snapshots/snapshots';
import { useLocalLibraryStore } from '../../stores/localLibraryStore';
import { useOrganizerSnapshotStore } from '../../stores/offlineStores';

function SessionDetail({ row }: { row: PrepareSessionRow }): ReactElement | null {
  const lookup = useLocalLibraryStore((s) => s.lookup);
  useLocalLibraryStore((s) => s.index); // re-render when the index changes
  if (row.error) return <Text className="text-error text-xs mt-0.5">{row.error}</Text>;
  if (!row.meta) return row.selected ? <Text className="text-text-secondary text-xs mt-0.5">Not fetched yet</Text> : null;
  const local = onDeviceCount(row.meta.relpaths, lookup);
  const inactive = row.meta.status === 'active' ? '' : ` · ${row.meta.status}, read only`;
  return (
    <Text className="text-text-secondary text-xs mt-0.5">
      {local} of {row.meta.relpaths.length} on device · updated {formatIndexedAgo(row.meta.fetchedAt, Date.now())}{inactive}
    </Text>
  );
}

function SessionRow({ row, onToggle }: { row: PrepareSessionRow; onToggle: () => void }): ReactElement {
  return (
    <Pressable testID={`prepare-session-${row.sessionId}`} onPress={onToggle} className="flex-row items-center px-4 py-3 border-b border-surface">
      <View className="flex-1 pr-3">
        <Text className="text-text-primary" numberOfLines={1}>{row.playlistName}{row.name ? ` · ${row.name}` : ''}</Text>
        <SessionDetail row={row} />
      </View>
      <Switch value={row.selected} onValueChange={onToggle} trackColor={{ true: '#7C4DFF', false: '#3A3A3A' }} thumbColor="#E0E0E0" />
    </Pressable>
  );
}

const NO_SESSIONS: readonly ActiveSessionSummary[] = [];

export function PrepareSessionsSection({ reachable }: { reachable: boolean }): ReactElement {
  const { index, errors, active: lastActive, toggle } = useOrganizerSnapshotStore();
  const { data } = useQuery({ queryKey: ['organizer', 'active-sessions'], queryFn: listActiveSessions, enabled: reachable });
  const active = data ?? (lastActive.length > 0 ? lastActive : NO_SESSIONS);
  const rows = prepareSessionRows(active, index, errors);
  return (
    <View className="mt-4">
      <Text className="text-text-primary font-bold px-4 py-2">Organizer sessions</Text>
      <Text className="text-text-secondary text-xs px-4 pb-2">Offline you can assign and unassign tracks in these. Linked buckets stay online only.</Text>
      {rows.length === 0 ? <Text className="text-text-secondary text-sm px-4 py-2">No organizer sessions yet.</Text> : null}
      {rows.map((row) => <SessionRow key={row.sessionId} row={row} onToggle={() => void toggle(row.sessionId, active)} />)}
    </View>
  );
}
