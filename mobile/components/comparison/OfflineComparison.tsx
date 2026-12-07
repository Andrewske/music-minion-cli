/**
 * Offline Compare: picker over prepared playlists, and a session that picks
 * pairs on the phone and queues votes in the outbox (plan Phase 4c).
 */
import { useCallback, useMemo, type ReactElement } from 'react';
import { View, Text, Pressable } from 'react-native';
import { CloudOff, PartyPopper } from 'lucide-react-native';
import { CompareFrame, ComparingView } from './ComparingView';
import { PlaylistPicker } from '../PlaylistPicker';
import { offlinePickerPlaylists, offlinePickerSubtitle } from '../../features/comparison/comparisonMode';
import type { OfflinePickerPlaylist } from '../../features/comparison/comparisonMode';
import { formatSessionProgress } from '../../features/comparison/comparisonState';
import type { PickerPlaylist } from '../../features/playlists/playlistPicker';
import { useOfflineComparison } from '../../hooks/useOfflineComparison';
import type { OfflineSessionState } from '../../hooks/useOfflineComparison';
import { useSnapshotStore } from '../../stores/offlineStores';
import { useLocalLibraryStore } from '../../stores/localLibraryStore';

export interface OfflinePlaylistChoice {
  readonly id: number;
  readonly name: string;
}

export function OfflinePlaylistPicker({ onSelect }: { onSelect: (p: OfflinePlaylistChoice) => void }): ReactElement {
  const index = useSnapshotStore((s) => s.index);
  const hydrated = useSnapshotStore((s) => s.hydrated);
  const lookup = useLocalLibraryStore((s) => s.lookup);
  const libraryIndex = useLocalLibraryStore((s) => s.index); // lookup is stable; recount when the index changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => offlinePickerPlaylists(index, lookup), [index, lookup, libraryIndex]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r] as const)), [rows]);
  const subtitle = useCallback((p: PickerPlaylist): string => {
    const row: OfflinePickerPlaylist | undefined = byId.get(p.id);
    return row ? offlinePickerSubtitle(row, Date.now()) : '';
  }, [byId]);
  return (
    <CompareFrame>
      <OfflineBanner />
      <PlaylistPicker
        playlists={rows}
        isLoading={!hydrated}
        error={null}
        searchPlaceholder="Find a prepared playlist"
        subtitle={subtitle}
        onSelect={(p) => onSelect({ id: p.id, name: p.name })}
        busyId={null}
        emptyText={'No playlists prepared for offline.\nPrepare some in Settings while online.'}
        optionTestID="comparison-playlist-option"
      />
    </CompareFrame>
  );
}

function OfflineBanner(): ReactElement {
  return (
    <View testID="comparison-offline-banner" className="flex-row items-center px-4 py-2 gap-2">
      <CloudOff size={16} color="#9E9E9E" />
      <Text className="text-text-secondary text-sm">Offline: votes sync when the server is back</Text>
    </View>
  );
}

interface MessageProps {
  title: string;
  body: string;
  testID: string;
  onExit: () => void;
  celebrate?: boolean;
}

function OfflineMessage({ title, body, testID, onExit, celebrate }: MessageProps): ReactElement {
  return (
    <CompareFrame>
      <View testID={testID} className="flex-1 justify-center items-center px-6">
        <View className="mb-4">
          {celebrate ? <PartyPopper size={44} color="#7C4DFF" strokeWidth={1.75} /> : <CloudOff size={44} color="#9E9E9E" strokeWidth={1.75} />}
        </View>
        <Text className="text-text-primary text-2xl font-bold mb-2 text-center">{title}</Text>
        <Text className="text-text-secondary text-base text-center mb-6">{body}</Text>
        <Pressable className="bg-primary rounded-lg px-8 py-4" onPress={onExit}>
          <Text className="text-white text-base font-semibold">Pick another playlist</Text>
        </Pressable>
      </View>
    </CompareFrame>
  );
}

type NoPair = Exclude<Extract<OfflineSessionState, { status: 'ready' }>['result'], { kind: 'pair' }>;

function resultMessage(r: NoPair): Omit<MessageProps, 'onExit'> {
  if (r.kind === 'not-enough-tracks') {
    return {
      testID: 'comparison-offline-not-enough', title: 'Not enough tracks on this phone',
      body: `${r.available} of ${r.total} tracks have audio on the device; comparing needs at least 2.`,
    };
  }
  return {
    testID: 'comparison-offline-complete', title: 'Ranking complete', celebrate: true,
    body: `On-device ranking is done for now (${r.progress.compared} / ${r.progress.total} pairs compared).`,
  };
}

export function OfflineComparisonSession({ playlist, onExit }: { playlist: OfflinePlaylistChoice; onExit: () => void }): ReactElement {
  const session = useOfflineComparison(playlist.id);
  const { state } = session;
  const local = useMemo(() => ({ toTrack: session.toTrack }), [session.toTrack]);
  if (state.status === 'loading') return <CompareFrame><View className="flex-1" /></CompareFrame>;
  if (state.status === 'error') return <OfflineMessage testID="comparison-offline-error" title="Can't compare offline" body={state.message} onExit={onExit} />;
  if (state.result.kind !== 'pair') return <OfflineMessage {...resultMessage(state.result)} onExit={onExit} />;
  const pair = state.result.pair;
  return (
    <ComparingView
      playlistName={playlist.name}
      pair={pair}
      voteCount={state.votes.length}
      voting={session.busy}
      onVoteA={() => void session.vote(pair.track_a.id)}
      onVoteB={() => void session.vote(pair.track_b.id)}
      onExit={onExit}
      local={local}
      undo={{ onUndo: () => void session.undo(), canUndo: state.votes.length > 0 && !session.busy }}
      subtitle={`Offline · ${formatSessionProgress(state.votes.length)}`}
    />
  );
}
