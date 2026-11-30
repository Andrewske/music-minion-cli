/**
 * One-screen comparison session: header, two flex cards, vote buttons pinned
 * at the bottom. No ScrollView and no bottom offsets: this screen's container
 * already ends above the root-level PlayerBar (which pads itself for the
 * bottom inset), so flex layout keeps the buttons visible.
 *
 * Shared by online and offline sessions; offline passes `local` (A/B plays
 * on-device files through the local player), an Undo and a subtitle.
 */
import type { ReactNode } from 'react';
import { View, Text } from 'react-native';
import type { ComparisonPair } from '@music-minion/shared';
import { SwipeableComparisonCard } from './SwipeableComparisonCard';
import { VoteButtons } from './VoteButtons';
import { SessionHeader } from './SessionHeader';
import type { SessionUndo } from './SessionHeader';
import { ScreenHeader } from '../ScreenHeader';
import { useComparisonPlayback } from '../../hooks/useComparisonPlayback';
import type { LocalComparisonPlayback } from '../../hooks/useComparisonPlayback';

export interface ComparingViewProps {
  playlistName: string;
  pair: ComparisonPair;
  voteCount: number;
  voting: boolean;
  onVoteA: () => void;
  onVoteB: () => void;
  onExit: () => void;
  local?: LocalComparisonPlayback;
  undo?: SessionUndo;
  subtitle?: string;
}

/** Picker / loading / done states: the Compare header over the body. */
export function CompareFrame({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Compare" />
      {children}
    </View>
  );
}

export function ComparingView(props: ComparingViewProps): React.JSX.Element {
  const { pair, voting, onVoteA, onVoteB } = props;
  const { playStateFor, toggle, playingElsewhere } = useComparisonPlayback(pair, props.local);

  return (
    <View testID="comparison-session" className="flex-1 bg-background">
      <SessionHeader playlistName={props.playlistName} voteCount={props.voteCount} onExit={props.onExit} undo={props.undo} subtitle={props.subtitle} />

      <View className="flex-1 pb-3">
        <SwipeableComparisonCard
          track={pair.track_a}
          label="A"
          onVote={onVoteA}
          onPress={() => toggle(pair.track_a)}
          playState={playStateFor(pair.track_a.id)}
          playingElsewhere={playingElsewhere}
          disabled={voting}
        />
        <View className="items-center py-1">
          <Text className="text-text-secondary font-bold text-xs tracking-widest">VS</Text>
        </View>
        <SwipeableComparisonCard
          track={pair.track_b}
          label="B"
          onVote={onVoteB}
          onPress={() => toggle(pair.track_b)}
          playState={playStateFor(pair.track_b.id)}
          playingElsewhere={playingElsewhere}
          disabled={voting}
        />
      </View>

      <View className="pb-3">
        <VoteButtons
          trackATitle={pair.track_a.title}
          trackBTitle={pair.track_b.title}
          onVoteA={onVoteA}
          onVoteB={onVoteB}
          disabled={voting}
        />
      </View>
    </View>
  );
}
