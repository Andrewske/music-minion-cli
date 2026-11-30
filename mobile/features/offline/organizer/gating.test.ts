import { describe, expect, it } from 'vitest';
import {
  INACTIVE_OFFLINE_REASON,
  LINKED_OFFLINE_REASON,
  OFFLINE_REASON,
  actionBlockedReason,
  assignableBuckets,
  bucketBlockedReason,
  type OrganizerAction,
} from './gating';
import { bucket, session } from './fixtures';

const SERVER_ONLY: OrganizerAction[] = [
  'createBucket', 'renameBucket', 'deleteBucket', 'moveBucket', 'shuffleBucket', 'reorderTracks', 'apply', 'finalize', 'sessions',
];

describe('organizer gating', () => {
  it('online: everything allowed', () => {
    const ctx = { reachable: true, session: session() };
    [...SERVER_ONLY, 'assign', 'unassign'].forEach((a) => expect(actionBlockedReason(a as OrganizerAction, ctx)).toBeNull());
    expect(bucketBlockedReason(bucket('l', [], 12), 'assign', ctx)).toBeNull();
  });

  it('offline: only assign/unassign, with a one-line reason for the rest', () => {
    const ctx = { reachable: false, session: session() };
    SERVER_ONLY.forEach((a) => expect(actionBlockedReason(a, ctx)).toBe(OFFLINE_REASON));
    expect(actionBlockedReason('assign', ctx)).toBeNull();
    expect(actionBlockedReason('unassign', ctx)).toBeNull();
  });

  it('offline: linked buckets are read-only', () => {
    const ctx = { reachable: false, session: session() };
    expect(bucketBlockedReason(bucket('l', [], 12), 'assign', ctx)).toBe(LINKED_OFFLINE_REASON);
    expect(bucketBlockedReason(bucket('l', [], 12), 'unassign', ctx)).toBe(LINKED_OFFLINE_REASON);
    expect(assignableBuckets([bucket('a'), bucket('l', [], 12)], ctx).map((b) => b.id)).toEqual(['a']);
  });

  it('offline: a parked/applied prepared session is read-only', () => {
    const ctx = { reachable: false, session: session({ status: 'parked' }) };
    expect(actionBlockedReason('assign', ctx)).toBe(INACTIVE_OFFLINE_REASON);
    expect(bucketBlockedReason(bucket('a'), 'assign', ctx)).toBe(INACTIVE_OFFLINE_REASON);
  });
});
