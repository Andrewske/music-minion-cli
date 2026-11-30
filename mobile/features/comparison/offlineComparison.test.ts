import { describe, expect, it } from 'vitest';
import type { ComparisonPair, TrackInfo } from '@music-minion/shared';
import { EMPTY_LOG, type AppliedRecord, type OutboxEntry, type OutboxEntryState, type OutboxLog } from '../offline/outbox/outboxTypes';
import type { WireComparisonSnapshot, WireComparisonTrack } from '../offline/snapshots/snapshots';
import {
  RECORD_KIND,
  UNDO_KIND,
  coverageBlockReason,
  nextOfflinePair,
  offlineProgress,
  onDeviceIds,
  pendingForProjection,
  recordPayload,
  settledComparisonPlaylists,
  undoStep,
} from './offlineComparison';
import type { SessionVote } from './offlineComparison';

const wireTrack = (id: number, relpath: string | null = `EDM/2026/${id}.opus`): WireComparisonTrack => ({
  id, title: `T${id}`, artist: null, libraryRelpath: relpath,
  rating: 1500, comparisonCount: 0, wins: 0, losses: 0, hasRating: false,
});

const snapshot = (tracks: WireComparisonTrack[], comparedPairs: [number, number][] = []): WireComparisonSnapshot => ({
  playlistId: 7, revision: 'r1', generatedAt: '2026-11-30T00:00:00Z', tracks, comparedPairs,
});

let seq = 0;
const entry = (id: string, kind: string, payload: unknown, state: OutboxEntryState = 'pending'): OutboxEntry => {
  seq += 1;
  return {
    id, seq, kind, payload, createdAt: '2026-11-30T00:00:00Z', serverId: 'pi',
    schemaVersion: 1, attempts: 0, state, entityKeys: ['playlist:7'],
  };
};

const record = (id: string, a: number, b: number, winner: number, state: OutboxEntryState = 'pending', playlistId = 7): OutboxEntry =>
  entry(id, RECORD_KIND, { playlistId, trackAId: a, trackBId: b, winnerId: winner, comparedAtUtc: '2026-11-30T01:00:00Z' }, state);

const log = (...entries: OutboxEntry[]): OutboxLog => ({ nextSeq: seq + 1, entries });

const info = (id: number): TrackInfo => ({ id, title: `T${id}`, rating: 1500, comparison_count: 0, wins: 0, losses: 0, has_waveform: false });
const vote = (commandId: string, a: number, b: number, winner: number): SessionVote => ({
  commandId,
  comparison: { playlistId: 7, trackAId: a, trackBId: b, winnerId: winner },
  pair: { track_a: info(a), track_b: info(b) },
});

const always = (): number => 0;

describe('pendingForProjection', () => {
  it('includes pending and sent records for this playlist, in seq order', () => {
    const l = log(record('r1', 1, 2, 1), record('r2', 3, 4, 4, 'sent'), record('x', 1, 3, 1, 'pending', 99));
    expect(pendingForProjection(l, 7, [], 'pi').map((c) => [c.trackAId, c.trackBId])).toEqual([[1, 2], [3, 4]]);
  });

  it('drops conflict/failed records and records that have an undo', () => {
    const l = log(
      record('r1', 1, 2, 1, 'conflict'),
      record('r2', 3, 4, 4, 'sent'),
      entry('u1', UNDO_KIND, { playlistId: 7, commandId: 'r2' }),
      record('r3', 5, 6, 5),
    );
    expect(pendingForProjection(l, 7, [], 'pi').map((c) => c.trackAId)).toEqual([5]);
  });

  it('keeps session votes that already drained out of the log, before queued ones', () => {
    const l = log(record('r2', 3, 4, 3));
    const session = [vote('r1', 1, 2, 1), vote('r2', 3, 4, 3)];
    expect(pendingForProjection(l, 7, session, 'pi').map((c) => c.trackAId)).toEqual([1, 3]);
  });
});

describe('nextOfflinePair', () => {
  const tracks = [wireTrack(1), wireTrack(2), wireTrack(3), wireTrack(4, null)];

  it('pairs only on-device tracks', () => {
    const snap = snapshot(tracks);
    const onDevice = onDeviceIds(snap, (r) => (r && !r.includes('/3.') ? `content://${r}` : null));
    expect([...onDevice]).toEqual([1, 2]);
    const result = nextOfflinePair({ snapshot: snap, pending: [], onDevice, rng: always });
    expect(result.kind).toBe('pair');
    if (result.kind === 'pair') expect([result.pair.track_a.id, result.pair.track_b.id].sort()).toEqual([1, 2]);
  });

  it('never repeats a pair that is pending in the outbox', () => {
    const snap = snapshot(tracks.slice(0, 2));
    const pending = pendingForProjection(log(record('r1', 1, 2, 1)), 7, [], 'pi');
    const result = nextOfflinePair({ snapshot: snap, pending, onDevice: new Set([1, 2]), rng: always });
    expect(result).toEqual({ kind: 'complete', progress: { compared: 1, total: 1, percentage: 100 } });
  });

  it('shows projected ratings from pending votes', () => {
    const snap = snapshot(tracks.slice(0, 3));
    const pending = pendingForProjection(log(record('r1', 1, 2, 1)), 7, [], 'pi');
    const result = nextOfflinePair({ snapshot: snap, pending, onDevice: new Set([1, 2, 3]), rng: always });
    if (result.kind !== 'pair') throw new Error(`expected a pair, got ${result.kind}`);
    const cards = [result.pair.track_a, result.pair.track_b];
    expect(cards.map((t) => t.id)).toContain(3);
    const rated = cards.find((t) => t.id !== 3);
    expect(rated?.comparison_count).toBe(1);
    expect(rated?.rating).not.toBe(1500);
  });

  it('reports not-enough-tracks with the playlist size', () => {
    const result = nextOfflinePair({ snapshot: snapshot(tracks), pending: [], onDevice: new Set([1]), rng: always });
    expect(result).toEqual({ kind: 'not-enough-tracks', available: 1, total: 4 });
  });
});

describe('undoStep', () => {
  const v = vote('r1', 1, 2, 1);

  it('discards a record that has not left the phone', () => {
    expect(undoStep(log(record('r1', 1, 2, 1, 'pending')), v)).toEqual({ kind: 'discard', commandId: 'r1' });
  });

  it('enqueues comparison.undo for a sent record', () => {
    expect(undoStep(log(record('r1', 1, 2, 1, 'sent')), v)).toEqual({ kind: 'enqueue-undo', payload: { playlistId: 7, commandId: 'r1' } });
  });

  it('enqueues comparison.undo when the record already drained out of the log', () => {
    expect(undoStep(log(), v).kind).toBe('enqueue-undo');
  });
});

describe('recordPayload', () => {
  it('builds the comparison.record wire payload with a UTC timestamp', () => {
    const pair: ComparisonPair = { track_a: info(1), track_b: info(2) };
    expect(recordPayload(7, pair, 2, new Date('2026-11-30T10:00:00Z'))).toEqual({
      playlistId: 7, trackAId: 1, trackBId: 2, winnerId: 2, comparedAtUtc: '2026-11-30T10:00:00.000Z',
    });
  });
});

describe('offlineProgress', () => {
  it('counts distinct compared pairs among on-device tracks', () => {
    const snap = snapshot([wireTrack(1), wireTrack(2), wireTrack(3)], [[1, 2], [2, 1], [1, 9]]);
    const p = offlineProgress(snap, [{ playlistId: 7, trackAId: 2, trackBId: 3, winnerId: 2 }], new Set([1, 2, 3]));
    expect(p).toEqual({ compared: 2, total: 3, percentage: 66.7 });
  });
});

const applied = (e: OutboxEntry): AppliedRecord => ({
  id: e.id, seq: e.seq, kind: e.kind, payload: e.payload, entityKeys: e.entityKeys, serverId: e.serverId,
  firstSentAt: '2026-11-30T01:00:00Z', appliedAt: '2026-11-30T01:00:01Z',
});

describe('settledComparisonPlaylists', () => {
  it('lists playlists with newly applied comparison records', () => {
    const prev: OutboxLog = { ...log(), applied: [] };
    const next: OutboxLog = { ...log(), applied: [applied(record('r1', 1, 2, 1, 'done')), applied(entry('p', 'play.record', {}, 'done'))] };
    expect(settledComparisonPlaylists(prev, next)).toEqual([7]);
    expect(settledComparisonPlaylists(next, next)).toEqual([]);
  });

  it('a discarded entry (gone from the log, never applied) settles nothing', () => {
    expect(settledComparisonPlaylists(log(record('r1', 1, 2, 1, 'conflict')), log())).toEqual([]);
  });
});

describe('applied journal in the projection', () => {
  it('keeps applied-but-unacked votes so the next offline session does not re-offer the pair', () => {
    const l: OutboxLog = { ...log(), applied: [applied(record('r1', 1, 2, 1, 'done'))] };
    expect(pendingForProjection(l, 7, [], 'pi').map((c) => [c.trackAId, c.trackBId])).toEqual([[1, 2]]);
    const pick = nextOfflinePair({ snapshot: snapshot([wireTrack(1), wireTrack(2)]), pending: pendingForProjection(l, 7, [], 'pi'), onDevice: new Set([1, 2]), rng: always });
    expect(pick.kind).toBe('complete');
  });

  it('an applied undo removes its applied record; another server is ignored', () => {
    const l: OutboxLog = {
      ...log(),
      applied: [applied(record('r1', 1, 2, 1, 'done')), applied(entry('u1', UNDO_KIND, { playlistId: 7, commandId: 'r1' }, 'done')),
        { ...applied(record('r9', 3, 4, 3, 'done')), serverId: 'other' }],
    };
    expect(pendingForProjection(l, 7, [], 'pi')).toEqual([]);
  });
});

describe('coverage loss blocks offline comparison (round 3)', () => {
  const lost = { ...EMPTY_LOG, coverageLost: [{ serverId: 'srv', entityKey: 'playlist:7', lostAtMark: 3 }] };

  it('refuses a snapshot whose playlist lost journal records until it is refreshed', () => {
    expect(coverageBlockReason(lost, 'srv', 7)).toMatch(/refresh it while online/i);
  });

  it('other playlists and other servers are unaffected', () => {
    expect(coverageBlockReason(lost, 'srv', 8)).toBeNull();
    expect(coverageBlockReason(lost, 'other', 7)).toBeNull();
    expect(coverageBlockReason(EMPTY_LOG, 'srv', 7)).toBeNull();
  });
});
