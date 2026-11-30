/** Test fixtures for the offline organizer modules. */
import type { Bucket, BucketSession } from '@music-minion/shared';
import type { OutboxEntry, OutboxEntryState, OutboxLog } from '../outbox/outboxTypes';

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
  entityKeys: [],
});

export const assign = (bucketId: string, trackId: number, state: OutboxEntryState = 'pending', sessionId = 's1'): OutboxEntry =>
  entry('bucket.assign', { sessionId, bucketId, trackId }, state);

export const unassign = (bucketId: string, trackId: number, state: OutboxEntryState = 'pending', sessionId = 's1'): OutboxEntry =>
  entry('bucket.unassign', { sessionId, bucketId, trackId }, state);

export const log = (...entries: OutboxEntry[]): OutboxLog => ({ nextSeq: seq + 1, entries });
