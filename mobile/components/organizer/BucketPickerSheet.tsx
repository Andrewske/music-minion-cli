/**
 * Bottom sheet for choosing which bucket a track goes into.
 * Nothing is assigned until the user taps a bucket; tapping the backdrop cancels.
 */
import { Modal, View, Text, Pressable, ScrollView, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Bucket } from '@music-minion/shared';

interface BucketPickerSheetProps {
  visible: boolean;
  trackLabel: string;
  buckets: readonly Bucket[];
  onPick: (bucket: Bucket) => void;
  onClose: () => void;
  /** Why a bucket can't take the track right now (e.g. linked, offline); null = pickable. */
  blockedReason?: (bucket: Bucket) => string | null;
}

export function BucketPickerSheet({
  visible,
  trackLabel,
  buckets,
  onPick,
  onClose,
  blockedReason,
}: BucketPickerSheetProps): React.JSX.Element {
  const insets = useSafeAreaInsets();

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable testID="bucket-picker-backdrop" style={styles.backdrop} onPress={onClose} />
      <View testID="bucket-picker-sheet" style={[styles.sheet, { paddingBottom: 16 + insets.bottom }]}>
        <View style={styles.grabber} />
        <Text style={styles.heading}>Add to bucket</Text>
        <Text style={styles.track} numberOfLines={2}>
          {trackLabel}
        </Text>
        <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
          {buckets.map((bucket, index) => (
            <BucketOption key={bucket.id} bucket={bucket} index={index} reason={blockedReason?.(bucket) ?? null} onPick={onPick} />
          ))}
        </ScrollView>
        <Pressable
          testID="bucket-picker-cancel"
          accessibilityRole="button"
          android_ripple={{ color: '#FFFFFF14' }}
          style={styles.cancel}
          onPress={onClose}
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

function BucketOption({ bucket, index, reason, onPick }: { bucket: Bucket; index: number; reason: string | null; onPick: (bucket: Bucket) => void }): React.JSX.Element {
  return (
    <Pressable
      testID={`bucket-option-${index}`}
      accessibilityRole="button"
      accessibilityLabel={reason ? `${bucket.name}: ${reason}` : `Add to ${bucket.name}`}
      accessibilityState={{ disabled: reason !== null }}
      disabled={reason !== null}
      // Static style + ripple: NativeWind's Pressable wrapper drops function styles.
      android_ripple={{ color: '#7C4DFF40' }}
      style={[styles.option, reason !== null && styles.optionBlocked]}
      onPress={() => onPick(bucket)}
    >
      <View style={styles.optionText}>
        <Text style={styles.optionName} numberOfLines={1}>
          {bucket.name}
        </Text>
        {reason ? <Text style={styles.optionReason} numberOfLines={1}>{reason}</Text> : null}
      </View>
      <Text style={styles.optionCount}>{bucket.track_ids.length}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  optionBlocked: { opacity: 0.5 },
  optionText: { flex: 1 },
  optionReason: { color: '#9E9E9E', fontSize: 12, marginTop: 2 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  sheet: {
    backgroundColor: '#1E1E1E',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 8,
    maxHeight: '75%',
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#444',
    marginBottom: 12,
  },
  heading: {
    color: '#9E9E9E',
    fontSize: 13,
  },
  track: {
    color: '#E0E0E0',
    fontSize: 16,
    fontWeight: '600',
    marginTop: 4,
    marginBottom: 12,
  },
  list: {
    flexGrow: 0,
  },
  listContent: {
    gap: 8,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: '#2A2A2A',
    overflow: 'hidden',
  },
  optionName: {
    flex: 1,
    color: '#E0E0E0',
    fontSize: 16,
    fontWeight: '600',
  },
  optionCount: {
    color: '#9E9E9E',
    fontSize: 13,
    fontFamily: 'monospace',
  },
  cancel: {
    marginTop: 12,
    borderRadius: 12,
    overflow: 'hidden',
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: {
    color: '#9E9E9E',
    fontSize: 15,
  },
});
