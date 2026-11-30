/**
 * The organizer's one write path for assign/unassign: append an outbox
 * command (acknowledged once it is on disk; the outbox drains right away
 * when the server is reachable). Linked buckets are the exception: their
 * playlist/SoundCloud side effects have no offline contract yet, so they use
 * the direct REST call, online only.
 */
import type { Bucket, BucketSession } from '@music-minion/shared';
import type { EnqueueOptions } from '../outbox/outboxTypes';
import { bucketBlockedReason } from './gating';
import { ASSIGN_KIND, UNASSIGN_KIND, type BucketTrackPayload, type OrganizerCommandKind } from './projection';
import { isLinkedBucket } from './sessionSnapshot';

export interface OrganizerCommand {
  readonly kind: OrganizerCommandKind;
  readonly payload: BucketTrackPayload;
  readonly entityKeys: readonly string[];
}

export interface MembershipWriteDeps {
  readonly enqueue: (kind: string, payload: unknown, entityKeys: readonly string[], opts?: EnqueueOptions) => Promise<unknown>;
  /** Server the shown session came from (prepared snapshot's serverId, or the live server); stamps the command. */
  readonly serverId: string | null;
  readonly direct: (kind: OrganizerCommandKind, bucketId: string, trackId: number) => Promise<unknown>;
  readonly isReachable: () => boolean;
}

export type WriteRoute = 'outbox' | 'direct';

export const organizerCommand = (kind: OrganizerCommandKind, sessionId: string, bucketId: string, trackId: number): OrganizerCommand => ({
  kind,
  payload: { sessionId, bucketId, trackId },
  entityKeys: [`session:${sessionId}`, `bucket:${bucketId}`],
});

export const kindFor = (action: 'assign' | 'unassign'): OrganizerCommandKind => (action === 'assign' ? ASSIGN_KIND : UNASSIGN_KIND);

/** Where a write goes, or the reason it can't happen now. */
export const writeRoute = (bucket: Bucket, action: 'assign' | 'unassign', reachable: boolean, session: BucketSession): WriteRoute | { blocked: string } => {
  const reason = bucketBlockedReason(bucket, action, { reachable, session });
  if (reason !== null) return { blocked: reason };
  return isLinkedBucket(bucket) ? 'direct' : 'outbox';
};

/** Throws with the gate's reason when blocked (callers toast it). */
export async function writeMembership(
  deps: MembershipWriteDeps,
  action: 'assign' | 'unassign',
  session: BucketSession,
  bucket: Bucket,
  trackId: number,
): Promise<WriteRoute> {
  const route = writeRoute(bucket, action, deps.isReachable(), session);
  if (typeof route !== 'string') throw new Error(route.blocked);
  const kind = kindFor(action);
  if (route === 'direct') await deps.direct(kind, bucket.id, trackId);
  else {
    const cmd = organizerCommand(kind, session.id, bucket.id, trackId);
    await deps.enqueue(cmd.kind, cmd.payload, cmd.entityKeys, deps.serverId === null ? undefined : { serverId: deps.serverId });
  }
  return route;
}
