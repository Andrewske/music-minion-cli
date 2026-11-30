import { describe, expect, it } from 'vitest';
import { judgeFetch, newlyApplied } from './appliedJournal';
import type { AppliedRecord, OutboxEntry, OutboxLog } from './outboxTypes';

const T = (s: number): string => new Date(s * 1000).toISOString();
const ms = (s: number): number => s * 1000;

const rec = (id: string, firstSent: number, applied: number, key = 'playlist:1', serverId = 'srv'): AppliedRecord => ({
  id, seq: Number(id.replace(/\D/g, '')) || 1, kind: 'comparison.record', payload: {}, entityKeys: [key], serverId,
  firstSentAt: T(firstSent), appliedAt: T(applied),
});

const entry = (id: string, state: OutboxEntry['state'], firstSent?: number): OutboxEntry => ({
  id, seq: 50, kind: 'comparison.record', payload: {}, createdAt: T(0), serverId: 'srv', schemaVersion: 1, attempts: 1, state,
  entityKeys: ['playlist:1'], ...(firstSent === undefined ? {} : { firstSentAt: T(firstSent) }),
});

const log = (entries: OutboxEntry[], applied: AppliedRecord[]): OutboxLog => ({ nextSeq: 99, entries, applied });

describe('judgeFetch', () => {
  const w = { startedAt: ms(100), endedAt: ms(110) };

  it('acks records applied before the fetch started, keeps ones sent after it ended', () => {
    const out = judgeFetch(log([], [rec('r1', 10, 20), rec('r2', 120, 130)]), 'srv', 'playlist:1', w);
    expect(out).toEqual({ kind: 'accept', included: [expect.objectContaining({ id: 'r1' })], excluded: [expect.objectContaining({ id: 'r2' })] });
  });

  it('rejects a snapshot fetched while an applied write may or may not be in it', () => {
    const out = judgeFetch(log([], [rec('r1', 95, 105)]), 'srv', 'playlist:1', w);
    expect(out.kind).toBe('reject');
  });

  it('rejects while a write for the entity is in flight (sent before the fetch ended)', () => {
    expect(judgeFetch(log([entry('e1', 'sent', 50)], []), 'srv', 'playlist:1', w).kind).toBe('reject');
  });

  it('pending and conflicted entries never block (not applied)', () => {
    expect(judgeFetch(log([entry('e1', 'pending'), entry('e2', 'conflict', 50)], []), 'srv', 'playlist:1', w).kind).toBe('accept');
  });

  it('ignores other entities and other servers', () => {
    const other = log([], [rec('r1', 95, 105, 'playlist:2'), rec('r3', 95, 105, 'playlist:1', 'other')]);
    expect(judgeFetch(other, 'srv', 'playlist:1', w)).toEqual({ kind: 'accept', included: [], excluded: [] });
  });
});

describe('newlyApplied', () => {
  it('lists records added between two logs', () => {
    const a = log([], [rec('r1', 1, 2)]);
    const b = log([], [rec('r1', 1, 2), rec('r2', 3, 4)]);
    expect(newlyApplied(a, b).map((r) => r.id)).toEqual(['r2']);
  });
});
