/**
 * Sticky session actions — always visible below the track list.
 * Sits above the global PlayerBar, which already pads for the bottom inset.
 * Deleting a session lives in the session switcher sheet.
 */
import { View, Text, Pressable, ActivityIndicator } from 'react-native';

interface SessionFooterProps {
  onApply: () => void;
  onFinish: () => void;
  isApplying: boolean;
  isFinishing: boolean;
  /** Apply/Finish need the server: when set, the footer shows this one line instead. */
  blockedReason?: string | null;
}

export function SessionFooter({ onApply, onFinish, isApplying, isFinishing, blockedReason }: SessionFooterProps): React.JSX.Element {
  if (blockedReason) {
    return (
      <View className="px-4 py-3 border-t border-neutral-800 bg-background">
        <Text testID="organizer-footer-blocked" className="text-text-secondary text-sm text-center">
          Apply / Finish · {blockedReason}
        </Text>
      </View>
    );
  }
  return (
    <View className="flex-row gap-2 px-4 py-2 border-t border-neutral-800 bg-background">
      <Pressable
        testID="organizer-finalize-btn"
        className="bg-surface rounded-lg px-4 py-3 items-center justify-center border border-neutral-700 active:opacity-70"
        onPress={onFinish}
        disabled={isFinishing}
      >
        {isFinishing ? (
          <ActivityIndicator color="#E0E0E0" size="small" />
        ) : (
          <Text className="text-text-primary text-sm font-medium">Finish</Text>
        )}
      </Pressable>
      <Pressable
        testID="organizer-apply-btn"
        className="flex-1 bg-primary rounded-lg py-3 items-center justify-center active:opacity-80"
        onPress={onApply}
        disabled={isApplying}
      >
        {isApplying ? (
          <ActivityIndicator color="#fff" size="small" />
        ) : (
          <Text className="text-white text-sm font-bold">Apply Order</Text>
        )}
      </Pressable>
    </View>
  );
}
