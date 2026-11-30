/**
 * "Resume on server": shown in local mode once the server is reachable again
 * and the sync WebSocket is up.
 * Reconnect never hands playback back on its own (plan Decision 3, Q6).
 */
import { memo, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Server } from 'lucide-react-native';
import { resumePlaybackOnServer } from '../../stores/localPlayer';
import { showResumeOnServer } from '../../features/local-player/facade';
import { useApiReachable, usePlaybackOwner, useRemoteControlReady } from './usePlayerView';

export const ResumeOnServerButton = memo(function ResumeOnServerButton({ compact }: { compact?: boolean }): ReactElement | null {
  const owner = usePlaybackOwner();
  const reachable = useApiReachable();
  const remoteReady = useRemoteControlReady();
  const [busy, setBusy] = useState(false);
  if (!showResumeOnServer(owner, reachable, remoteReady)) return null;
  const onPress = (): void => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setBusy(true);
    void resumePlaybackOnServer().finally(() => setBusy(false));
  };
  return (
    <Pressable
      testID="resume-on-server"
      accessibilityRole="button"
      accessibilityLabel="Resume on Music Minion server"
      disabled={busy}
      onPress={onPress}
      android_ripple={{ color: '#7C4DFF33' }}
      style={[styles.chip, compact ? styles.compact : null]}
    >
      <Server size={compact ? 12 : 14} color="#B39DFF" strokeWidth={2.25} />
      <Text style={styles.text} numberOfLines={1}>{busy ? 'Resuming…' : 'Resume on server'}</Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'center',
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    backgroundColor: '#7C4DFF1F',
    overflow: 'hidden',
  },
  compact: { alignSelf: 'flex-start', marginLeft: 48, marginTop: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10 },
  text: { color: '#B39DFF', fontSize: 12, fontWeight: '600' },
});
