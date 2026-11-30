/**
 * Settings > Offline: the manual Offline mode toggle, API reachability,
 * links to Prepare offline and Sync issues ("Pending changes (n)").
 */
import type { ReactElement } from 'react';
import { Pressable, Switch, Text, View } from 'react-native';
import { router } from 'expo-router';
import { ChevronRight } from 'lucide-react-native';
import { isApiReachable } from '../../features/offline/connectivity/connectivity';
import { pendingCount } from '../../features/offline/outbox/outboxService';
import { useConnectivityStore, useOutboxStore } from '../../stores/offlineStores';

function statusLine(manualOffline: boolean, reachable: boolean, lastError: string | null): string {
  if (manualOffline) return 'Offline mode is on: nothing is sent to the server.';
  if (reachable) return 'Server reachable. Pending changes sync automatically.';
  return `Server unreachable${lastError ? ` (${lastError})` : ''}. Changes wait on the phone.`;
}

function LinkRow({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }): ReactElement {
  return (
    <Pressable testID={testID} onPress={onPress} className="flex-row items-center justify-between bg-surface rounded-lg px-4 py-3 mt-3">
      <Text className="text-text-primary">{label}</Text>
      <ChevronRight size={18} color="#9E9E9E" />
    </Pressable>
  );
}

export function OfflineSection(): ReactElement {
  const manualOffline = useConnectivityStore((s) => s.manualOffline);
  const reachable = useConnectivityStore(isApiReachable);
  const lastError = useConnectivityStore((s) => s.lastError);
  const setManualOffline = useConnectivityStore((s) => s.setManualOffline);
  const pending = useOutboxStore((s) => pendingCount(s.log));
  return (
    <View className="mt-8">
      <Text className="text-text-primary text-lg font-bold mb-1">Offline</Text>
      <View className="flex-row items-center justify-between">
        <Text className="text-text-primary">Offline mode</Text>
        <Switch
          testID="settings-offline-mode"
          value={manualOffline}
          onValueChange={setManualOffline}
          trackColor={{ true: '#7C4DFF', false: '#3A3A3A' }}
          thumbColor="#E0E0E0"
        />
      </View>
      <Text className="text-text-secondary text-sm mt-1">{statusLine(manualOffline, reachable, lastError)}</Text>
      <LinkRow testID="settings-prepare-offline" label="Prepare offline" onPress={() => router.push('/prepare-offline')} />
      <LinkRow testID="settings-pending-changes" label={`Pending changes (${pending})`} onPress={() => router.push('/sync-issues')} />
    </View>
  );
}
