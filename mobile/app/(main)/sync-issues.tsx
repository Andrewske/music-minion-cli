/**
 * Sync issues (reached from Settings > Pending changes): outbox entries that
 * need a decision or explain why they wait, with the server's error text.
 * Actions per kind come from ISSUE_ACTIONS: Reissue (new command id, same
 * change, after fixing the cause), Retry (resend now), Discard. Plain pending
 * entries are only counted: they drain on their own.
 */
import { useState, type ReactElement } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { ScreenHeader } from '../../components/ScreenHeader';
import { ISSUE_ACTIONS, pendingCount, syncIssues, type SyncIssue } from '../../features/offline/outbox/outboxService';
import { outboxService, useConnectivityStore, useOutboxStore } from '../../stores/offlineStores';

const KIND_LABEL: Record<SyncIssue['kind'], string> = {
  conflict: 'Conflict',
  failed: 'Failed',
  stale: 'Unconfirmed too long',
  quarantined: 'Other server',
  unsupported: 'Server too old',
  blocked: 'Waiting',
};

type Action = (typeof ISSUE_ACTIONS)[SyncIssue['kind']][number];

const ACTION_LABEL: Record<Action, string> = { reissue: 'Reissue', retry: 'Retry', discard: 'Discard' };

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs an action and returns the line to show under the list. */
async function runAction(action: Action, id: string): Promise<string> {
  try {
    if (action === 'retry') return (await outboxService.retry()) ? 'Sending again.' : 'Offline: it will send when the server is back.';
    if (action === 'reissue') return (await outboxService.reissue(id)) ? 'Reissued as a new change.' : 'This change can no longer be reissued.';
    const result = await outboxService.discardIssue(id);
    return result.removed ? 'Discarded.' : `Not discarded: ${result.reason}.`;
  } catch (err) {
    return `${ACTION_LABEL[action]} failed: ${errorText(err)}`;
  }
}

function SmallButton({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }): ReactElement {
  return (
    <Pressable testID={testID} onPress={onPress} className="bg-surface border border-primary rounded-lg px-3 py-1.5">
      <Text className="text-primary text-sm font-semibold">{label}</Text>
    </Pressable>
  );
}

function IssueRow({ issue, onResult }: { issue: SyncIssue; onResult: (message: string) => void }): ReactElement {
  const { entry, kind } = issue;
  return (
    <View className="px-4 py-3 border-b border-surface" testID={`sync-issue-${entry.id}`}>
      <Text className="text-text-primary font-semibold">{KIND_LABEL[kind]} · {entry.kind}</Text>
      <Text className="text-text-secondary text-xs mt-0.5">{new Date(entry.createdAt).toLocaleString()} · {entry.entityKeys.join(', ')}</Text>
      {entry.lastError ? <Text className="text-error text-sm mt-1">{entry.lastError}</Text> : null}
      <View className="flex-row gap-3 mt-2">
        {ISSUE_ACTIONS[kind].map((action) => (
          <SmallButton
            key={action}
            testID={`sync-${action}-${entry.id}`}
            label={ACTION_LABEL[action]}
            onPress={() => void runAction(action, entry.id).then(onResult)}
          />
        ))}
      </View>
    </View>
  );
}

export default function SyncIssuesScreen(): ReactElement {
  const log = useOutboxStore((s) => s.log);
  const loadError = useOutboxStore((s) => s.loadError);
  const knownServerId = useConnectivityStore((s) => s.knownServerId);
  const [message, setMessage] = useState<string | null>(null);
  const issues = syncIssues(log, knownServerId);
  const pending = pendingCount(log) - issues.length;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Pending changes" onBack={() => router.navigate('/settings')} />
      {loadError ? <Text className="text-error text-sm px-4 py-2">{loadError}</Text> : null}
      <Text className="text-text-secondary text-sm px-4 py-2">
        {pending} waiting to sync · {issues.length} need attention
      </Text>
      {message ? <Text testID="sync-action-result" className="text-text-primary text-sm px-4 pb-2">{message}</Text> : null}
      <FlatList
        data={issues}
        keyExtractor={(i) => i.entry.id}
        renderItem={({ item }) => <IssueRow issue={item} onResult={setMessage} />}
        ListEmptyComponent={<Text className="text-text-secondary text-center mt-8">No sync issues.</Text>}
        contentContainerStyle={{ paddingBottom: 80 }}
      />
    </View>
  );
}
