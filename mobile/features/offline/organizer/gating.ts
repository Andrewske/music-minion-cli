/**
 * What the organizer may do right now (plan Phase 4a). Offline, only
 * assign/unassign in an active session on unlinked buckets go through the
 * outbox; everything else needs the server and says so in one line.
 */
import type { Bucket, BucketSession } from '@music-minion/shared';
import { isLinkedBucket } from './sessionSnapshot';

export type OrganizerAction =
  | 'assign'
  | 'unassign'
  | 'createBucket'
  | 'renameBucket'
  | 'deleteBucket'
  | 'moveBucket'
  | 'shuffleBucket'
  | 'reorderTracks'
  | 'apply'
  | 'finalize'
  | 'sessions';

export interface GateContext {
  readonly reachable: boolean;
  readonly session: BucketSession | undefined;
}

export const OFFLINE_REASON = 'Offline: needs the server';
export const LINKED_OFFLINE_REASON = 'Linked to a playlist: online only';
export const INACTIVE_OFFLINE_REASON = 'Session is not active: reopen it online';

const OFFLINE_ACTIONS: ReadonlySet<OrganizerAction> = new Set(['assign', 'unassign']);

/** null = allowed; otherwise the one-line reason shown in place of the action. */
export const actionBlockedReason = (action: OrganizerAction, ctx: GateContext): string | null => {
  if (ctx.reachable) return null;
  if (!OFFLINE_ACTIONS.has(action)) return OFFLINE_REASON;
  return ctx.session && ctx.session.status !== 'active' ? INACTIVE_OFFLINE_REASON : null;
};

/** Assign/unassign on this bucket: linked buckets are online only. */
export const bucketBlockedReason = (bucket: Bucket, action: 'assign' | 'unassign', ctx: GateContext): string | null => {
  const base = actionBlockedReason(action, ctx);
  if (base !== null) return base;
  return !ctx.reachable && isLinkedBucket(bucket) ? LINKED_OFFLINE_REASON : null;
};

/** Buckets the picker may offer for an assign right now. */
export const assignableBuckets = (buckets: readonly Bucket[], ctx: GateContext): Bucket[] =>
  buckets.filter((b) => bucketBlockedReason(b, 'assign', ctx) === null);
