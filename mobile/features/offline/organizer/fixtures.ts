/** Test fixtures for the offline organizer modules. */
import type { Bucket, BucketSession } from '@music-minion/shared';
import type { AppliedRecord, OutboxEntry, OutboxEntryState, OutboxLog } from '../outbox/outboxTypes';

export const bucket = (id: string, trackIds: number[] = [], linked: number | null = null): Bucket => ({
  id,
  name: `Bucket ${id}`,
  emoji_id: null,
  position: 0,
  track_ids: trackIds,
  linked_playlist_id: linked,
  linked_playlist_name: linked === null ? null : `Linked ${linked}`,
  linked_playlist_soundcloud_id: null,
});

export const session = (overrides: Partial<BucketSession> = {}): BucketSession => ({
  id: 's1',
  playlist_id: 7,
  status: 'active',
  name: null,
  created_at: '2026-11-30T00:00:00',
  buckets: [bucket('a'), bucket('b', [4])],
  unassigned_track_ids: [1, 2, 3],
  ...overrides,
});

let seq = 0;

export const entry = (
  kind: string,
  payload: unknown,
  state: OutboxEntryState = 'pending',
  id = `e${++seq}`,
  entityKeys: readonly string[] = [],
): OutboxEntry => ({
  id,
  seq: ++seq,
  kind,
  payload,
  createdAt: '2026-11-30T00:00:00.000Z',
  serverId: 'srv',
  schemaVersion: 1,
  attempts: 0,
  state,
  entityKeys,
});

export const assign = (bucketId: string, trackId: number, state: OutboxEntryState = 'pending', sessionId = 's1'): OutboxEntry =>
  entry('bucket.assign', { sessionId, bucketId, trackId }, state, undefined, [`session:${sessionId}`, `bucket:${bucketId}`]);

export const unassign = (bucketId: string, trackId: number, state: OutboxEntryState = 'pending', sessionId = 's1'): OutboxEntry =>
  entry('bucket.unassign', { sessionId, bucketId, trackId }, state, undefined, [`session:${sessionId}`, `bucket:${bucketId}`]);

/** An applied-journal record for an organizer entry (server applied it inside [firstSentAt, appliedAt]). */
export const appliedRecord = (e: OutboxEntry, firstSentAt: number, appliedAt: number): AppliedRecord => ({
  id: e.id, seq: e.seq, kind: e.kind, payload: e.payload, entityKeys: e.entityKeys, serverId: e.serverId,
  firstSentAt: new Date(firstSentAt).toISOString(), appliedAt: new Date(appliedAt).toISOString(),
});

export const log = (...entries: OutboxEntry[]): OutboxLog => ({ nextSeq: seq + 1, entries });
