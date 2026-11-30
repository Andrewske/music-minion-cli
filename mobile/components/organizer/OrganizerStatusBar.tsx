/**
 * One-line organizer status under the header: offline source + age, how many
 * changes wait to sync, and a conflicts badge that opens Pending changes.
 */
import type { ReactElement } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { AlertTriangle } from 'lucide-react-native';
import { formatIndexedAgo } from '../../features/local-library/format';

interface OrganizerStatusBarProps {
  reachable: boolean;
  /** When the shown server copy was fetched (ms); null when unknown. */
  asOf: number | null;
  pending: number;
  conflicts: number;
  /** An action is waiting for this session's changes to reach the server. */
  syncing?: boolean;
}

function statusText({ reachable, asOf, pending, syncing }: OrganizerStatusBarProps): string | null {
  const waiting = syncing ? `Syncing ${pending} change${pending === 1 ? '' : 's'}…` : pending > 0 ? `${pending} waiting to sync` : null;
  if (reachable) return waiting;
  const age = asOf ? `prepared ${formatIndexedAgo(asOf, Date.now())}` : 'prepared copy';
  return ['Offline', age, waiting].filter(Boolean).join(' · ');
}

export function OrganizerStatusBar(props: OrganizerStatusBarProps): ReactElement | null {
  const text = statusText(props);
  if (!text && props.conflicts === 0) return null;
  return (
    <View className="flex-row items-center px-4 py-1.5 gap-2 bg-surface">
      <Text testID="organizer-status" className="flex-1 text-text-secondary text-xs" numberOfLines={1}>{text ?? ''}</Text>
      {props.conflicts > 0 ? (
        <Pressable
          testID="organizer-conflicts-badge"
          accessibilityRole="button"
          accessibilityLabel={`${props.conflicts} sync issues, open Pending changes`}
          onPress={() => router.navigate('/sync-issues')}
          className="flex-row items-center gap-1 bg-error rounded-full px-2 py-0.5"
        >
          <AlertTriangle size={12} color="#FFFFFF" />
          <Text className="text-white text-xs font-bold">{props.conflicts}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
