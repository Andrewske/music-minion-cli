/**
 * Comparison session header: ← exit, playlist name, session progress, streak.
 * Offline sessions also get an Undo button (online sessions pass no `undo`).
 */
import { View } from 'react-native';
import { Undo2 } from 'lucide-react-native';
import { StreakCounter } from './StreakCounter';
import { HeaderIconButton, ScreenHeader } from '../ScreenHeader';
import { formatSessionProgress } from '../../features/comparison/comparisonState';

export interface SessionUndo {
  onUndo: () => void;
  canUndo: boolean;
}

interface SessionHeaderProps {
  playlistName: string;
  voteCount: number;
  onExit: () => void;
  /** Second-line override, e.g. "Offline · 3 votes this session". */
  subtitle?: string;
  undo?: SessionUndo;
}

export function SessionHeader({ playlistName, voteCount, onExit, subtitle, undo }: SessionHeaderProps): React.JSX.Element {
  return (
    <ScreenHeader
      title={playlistName}
      titleTestID="comparison-playlist-name"
      subtitle={subtitle ?? formatSessionProgress(voteCount)}
      subtitleTestID="comparison-session-progress"
      onBack={onExit}
      backLabel="Exit comparison session"
      backTestID="comparison-exit"
      right={
        <View style={{ paddingRight: 8, flexDirection: 'row', alignItems: 'center' }}>
          {undo && (
            <HeaderIconButton icon={Undo2} label="Undo last vote" testID="comparison-undo" onPress={undo.onUndo} disabled={!undo.canUndo} />
          )}
          <StreakCounter voteCount={voteCount} />
        </View>
      }
    />
  );
}
