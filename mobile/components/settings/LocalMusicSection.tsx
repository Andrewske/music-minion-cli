/**
 * Settings > Local music: pick the Syncthing music folder (SAF tree), see how
 * many audio files are indexed and when, re-index on demand. Indexed tracks
 * play from the phone instead of streaming from the server.
 */
import type { ReactElement } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { useLocalLibraryStore } from '../../stores/localLibraryStore';
import { describeRoot, formatFileCount, formatIndexedAgo } from '../../features/local-library/format';
import type { LocalIndex } from '../../features/local-library/libraryIndex';

function IndexSummary({ index }: { index: LocalIndex | null }): ReactElement {
  if (!index) {
    return (
      <Text className="text-text-secondary text-sm mb-3">
        No folder picked. Pick the Syncthing Music folder (the one that holds EDM/) so its tracks play from the phone.
      </Text>
    );
  }
  return (
    <View className="mb-3" testID="settings-local-music-summary">
      <Text className="text-text-primary text-sm font-semibold">{describeRoot(index.rootUri)}</Text>
      <Text className="text-text-secondary text-sm">
        {formatFileCount(index.count)} · indexed {formatIndexedAgo(index.indexedAt, Date.now())}
      </Text>
    </View>
  );
}

function ActionButton({ label, onPress, disabled, testID }: { label: string; onPress: () => void; disabled: boolean; testID: string }): ReactElement {
  return (
    <Pressable testID={testID} className="flex-1 bg-surface rounded-lg py-3 items-center border border-primary" onPress={onPress} disabled={disabled}>
      <Text className="text-primary font-semibold">{label}</Text>
    </Pressable>
  );
}

export function LocalMusicSection(): ReactElement {
  const index = useLocalLibraryStore((s) => s.index);
  const status = useLocalLibraryStore((s) => s.status);
  const error = useLocalLibraryStore((s) => s.error);
  const pickRoot = useLocalLibraryStore((s) => s.pickRoot);
  const reindex = useLocalLibraryStore((s) => s.reindex);
  const busy = status === 'indexing' || status === 'loading';
  return (
    <View className="mt-8">
      <Text className="text-text-primary text-lg font-bold mb-1">Local music</Text>
      <IndexSummary index={index} />
      {busy ? <ActivityIndicator color="#7C4DFF" className="mb-3" /> : null}
      {error ? <Text className="text-error text-sm mb-3">{error}</Text> : null}
      <View className="flex-row gap-3">
        <ActionButton testID="settings-local-music-pick" label={index ? 'Change folder' : 'Pick folder'} onPress={() => void pickRoot()} disabled={busy} />
        {index ? <ActionButton testID="settings-local-music-reindex" label="Re-index" onPress={() => void reindex()} disabled={busy} /> : null}
      </View>
    </View>
  );
}
