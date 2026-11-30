/**
 * Sync issues (reached from Settings > Pending changes): outbox entries that
 * need a decision (conflict, failed, written against another server), with
 * the server's error text, Retry and Discard. Plain pending entries are only
 * counted: they drain on their own.
 */
import type { ReactElement } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { ScreenHeader } from '../../components/ScreenHeader';
import { pendingCount, syncIssues, type SyncIssue } from '../../features/offline/outbox/outboxService';
import { outboxService, useConnectivityStore, useOutboxStore } from '../../stores/offlineStores';

const KIND_LABEL: Record<SyncIssue['kind'], string> = {
  conflict: 'Conflict',
  failed: 'Failed',
  quarantined: 'Other server',
};

function SmallButton({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }): ReactElement {
  return (
    <Pressable testID={testID} onPress={onPress} className="bg-surface border border-primary rounded-lg px-3 py-1.5">
      <Text className="text-primary text-sm font-semibold">{label}</Text>
    </Pressable>
  );
}

function IssueRow({ issue }: { issue: SyncIssue }): ReactElement {
  const { entry, kind } = issue;
  return (
    <View className="px-4 py-3 border-b border-surface" testID={`sync-issue-${entry.id}`}>
      <Text className="text-text-primary font-semibold">{KIND_LABEL[kind]} · {entry.kind}</Text>
      <Text className="text-text-secondary text-xs mt-0.5">{new Date(entry.createdAt).toLocaleString()} · {entry.entityKeys.join(', ')}</Text>
      {entry.lastError ? <Text className="text-error text-sm mt-1">{entry.lastError}</Text> : null}
      <View className="flex-row gap-3 mt-2">
        {kind === 'quarantined' ? null : <SmallButton testID={`sync-retry-${entry.id}`} label="Retry" onPress={() => void outboxService.retry(entry.id)} />}
        <SmallButton testID={`sync-discard-${entry.id}`} label="Discard" onPress={() => void outboxService.discard(entry.id)} />
      </View>
    </View>
  );
}

export default function SyncIssuesScreen(): ReactElement {
  const log = useOutboxStore((s) => s.log);
  const loadError = useOutboxStore((s) => s.loadError);
  const knownServerId = useConnectivityStore((s) => s.knownServerId);
  const issues = syncIssues(log, knownServerId);
  const pending = pendingCount(log) - issues.length;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Pending changes" onBack={() => router.navigate('/settings')} />
      {loadError ? <Text className="text-error text-sm px-4 py-2">{loadError}</Text> : null}
      <Text className="text-text-secondary text-sm px-4 py-2">
        {pending} waiting to sync · {issues.length} need attention
      </Text>
      <FlatList
        data={issues}
        keyExtractor={(i) => i.entry.id}
        renderItem={({ item }) => <IssueRow issue={item} />}
        ListEmptyComponent={<Text className="text-text-secondary text-center mt-8">No sync issues.</Text>}
        contentContainerStyle={{ paddingBottom: 80 }}
      />
    </View>
  );
}
