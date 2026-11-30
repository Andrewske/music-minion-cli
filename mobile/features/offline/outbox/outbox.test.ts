import { describe, expect, it } from 'vitest';
import {
  ackApplied,
  appendEntry,
  appliedMark,
  clearCoverage,
  coverageLost,
  applyServerResults,
  blockedIds,
  compact,
  discardEntry,
  markSent,
  nextBatch,
  markStale,
  quarantined,
  reissueEntry,
  restoreClaimed,
  toCommand,
  unsettled,
} from './outbox';
import { APPLIED_JOURNAL_CAP, EMPTY_LOG, STALE_SENT_AFTER_MS, type OutboxCommandInput, type OutboxLog } from './outboxTypes';

const NOW = new Date('2026-11-30T12:00:00Z');
const cmd = (keys: string[], kind = 'bucket.assign'): OutboxCommandInput => ({
  kind,
  payload: { keys },
  entityKeys: keys,
});

const build = (specs: { id: string; keys: string[]; server?: string }[]): OutboxLog =>
  specs.reduce(
    (log, s) => appendEntry(log, cmd(s.keys), { id: s.id, now: NOW, serverId: s.server ?? 'srv' }),
    EMPTY_LOG,
  );

const ids = (entries: readonly { id: string }[]): string[] => entries.map((e) => e.id);

describe('appendEntry', () => {
  it('assigns increasing seqs and fills defaults', () => {
    const log = build([{ id: 'a', keys: ['k1'] }, { id: 'b', keys: ['k2'] }]);
    expect(log.nextSeq).toBe(3);
    expect(log.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(log.entries[0]).toMatchObject({
      state: 'pending',
      attempts: 0,
      schemaVersion: 1,
      serverId: 'srv',
      createdAt: '2026-11-30T12:00:00.000Z',
    });
    expect(log.entries[0]).not.toHaveProperty('baseRevision');
  });

  it('keeps baseRevision and never mutates the input log', () => {
    const before = build([{ id: 'a', keys: ['k'] }]);
    const after = appendEntry(
      before,
      { ...cmd(['k']), baseRevision: 7 },
      { id: 'b', now: NOW, serverId: 'srv' },
    );
    expect(after.entries[1].baseRevision).toBe(7);
    expect(before.entries).toHaveLength(1);
  });

  it('keeps the applied journal when a new command is appended', () => {
    const journal = [{ id: 'old', kind: 'comparison.record', entityKeys: ['playlist:1'], serverId: 'srv', payload: {}, result: {}, firstSentAt: NOW.toISOString(), appliedAt: NOW.toISOString() }];
    const log = { ...build([]), applied: journal } as unknown as Parameters<typeof appendEntry>[0];
    const next = appendEntry(log, cmd(['k']), { id: 'b', now: NOW, serverId: 'srv' });
    expect(next.applied).toBe(log.applied);
  });

  it('does not reuse seqs after compaction', () => {
    const log = build([{ id: 'a', keys: ['k'] }]);
    const done = compact(applyServerResults(markSent(log, ['a']), [{ id: 'a', status: 'applied' }]), new Date(0));
    const next = appendEntry(done, cmd(['k']), { id: 'b', now: NOW, serverId: 'srv' });
    expect(next.entries[0].seq).toBe(2);
  });
});

describe('nextBatch', () => {
  it('returns deliverable entries in seq order up to the limit', () => {
    const log = build([
      { id: 'a', keys: ['1'] },
      { id: 'b', keys: ['2'] },
      { id: 'c', keys: ['3'] },
    ]);
    expect(ids(nextBatch(log, 'srv', 2))).toEqual(['a', 'b']);
  });

  it('lets several entries on one entity share a batch (server blocks dependents)', () => {
    const log = build([
      { id: 'a', keys: ['playlist:1'] },
      { id: 'b', keys: ['playlist:1'] },
      { id: 'c', keys: ['playlist:1'] },
    ]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['a', 'b', 'c']);
  });

  it('keeps unsupported and blocked results pending with a reason', () => {
    const log = markSent(build([{ id: 'a', keys: ['1'] }, { id: 'b', keys: ['2'] }]), ['a', 'b']);
    const next = applyServerResults(log, [
      { id: 'a', status: 'unsupported' },
      { id: 'b', status: 'blocked' },
    ]);
    expect(next.entries.map((e) => e.state)).toEqual(['pending', 'pending']);
    expect(next.entries.every((e) => typeof e.lastError === 'string')).toBe(true);
  });

  it('includes sent entries so a lost response resends the same id', () => {
    const log = markSent(build([{ id: 'a', keys: ['1'] }]), ['a']);
    const batch = nextBatch(log, 'srv', 10);
    expect(ids(batch)).toEqual(['a']);
    expect(batch[0].attempts).toBe(1);
  });

  it('blocks only entries sharing an entity with a conflict', () => {
    const sent = markSent(
      build([
        { id: 'a', keys: ['bucket:x'] },
        { id: 'b', keys: ['bucket:x'] },
        { id: 'c', keys: ['bucket:y'] },
      ]),
      ['a'],
    );
    const log = applyServerResults(sent, [{ id: 'a', status: 'conflict' }]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['c']);
    expect([...blockedIds(log, 'srv')]).toEqual(['b']);
  });

  it('propagates blocking transitively through shared keys', () => {
    const base = build([
      { id: 'a', keys: ['bucket:x'] },
      { id: 'b', keys: ['bucket:x', 'playlist:1'] },
      { id: 'c', keys: ['playlist:1'] },
      { id: 'd', keys: ['playlist:2'] },
    ]);
    const log = applyServerResults(markSent(base, ['a']), [{ id: 'a', status: 'invalid' }]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['d']);
  });

  it('does not block entries that came before the conflict', () => {
    const base = build([
      { id: 'a', keys: ['k'] },
      { id: 'b', keys: ['k'] },
    ]);
    const log = applyServerResults(markSent(base, ['a', 'b']), [{ id: 'b', status: 'conflict' }]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['a']);
  });

  it('quarantines entries written against another server', () => {
    const log = build([
      { id: 'old', keys: ['k'], server: 'other' },
      { id: 'a', keys: ['k'] },
    ]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['a']);
    expect(ids(quarantined(log, 'srv'))).toEqual(['old']);
    expect(ids(nextBatch(log, 'other', 10))).toEqual(['old']);
  });

  it('ignores a foreign conflict when computing blocks', () => {
    const base = build([
      { id: 'old', keys: ['k'], server: 'other' },
      { id: 'a', keys: ['k'] },
    ]);
    const log = applyServerResults(markSent(base, ['old']), [{ id: 'old', status: 'conflict' }]);
    expect(ids(nextBatch(log, 'srv', 10))).toEqual(['a']);
  });
});

describe('applyServerResults', () => {
  const sent = markSent(
    build([
      { id: 'a', keys: ['1'] },
      { id: 'b', keys: ['2'] },
      { id: 'c', keys: ['3'] },
      { id: 'd', keys: ['4'] },
      { id: 'e', keys: ['5'] },
    ]),
    ['a', 'b', 'c', 'd', 'e'],
  );

  it('maps every status', () => {
    const log = applyServerResults(sent, [
      { id: 'a', status: 'applied' },
      { id: 'b', status: 'duplicate' },
      { id: 'c', status: 'conflict', error: 'bucket gone' },
      { id: 'd', status: 'invalid' },
      { id: 'e', status: 'mismatch' },
    ]);
    expect(log.entries.map((e) => [e.id, e.state, e.lastError])).toEqual([
      ['a', 'done', undefined],
      ['b', 'done', undefined],
      ['c', 'conflict', 'bucket gone'],
      ['d', 'failed', 'invalid command'],
      ['e', 'failed', 'command id reused with a different payload'],
    ]);
  });

  it('leaves entries without a result as sent', () => {
    const log = applyServerResults(sent, [{ id: 'a', status: 'applied' }]);
    expect(log.entries[1].state).toBe('sent');
  });

  it('ignores results for entries that were not sent', () => {
    const log = applyServerResults(build([{ id: 'a', keys: ['1'] }]), [{ id: 'a', status: 'applied' }]);
    expect(log.entries[0].state).toBe('pending');
  });

  it('clears an old network error once applied', () => {
    const withErr = { ...sent, entries: sent.entries.map((e) => ({ ...e, lastError: 'timeout' })) };
    const log = applyServerResults(withErr, [{ id: 'a', status: 'applied' }]);
    expect(log.entries[0]).not.toHaveProperty('lastError');
  });
});

describe('compact / retry / discard', () => {
  const base = markSent(
    build([
      { id: 'a', keys: ['k'] },
      { id: 'b', keys: ['k'] },
      { id: 'c', keys: ['z'] },
    ]),
    ['a', 'b'],
  );
  const log = applyServerResults(base, [
    { id: 'a', status: 'applied' },
    { id: 'b', status: 'conflict' },
  ]);

  it('compaction drops done entries only', () => {
    expect(ids(compact(log, new Date(0)).entries)).toEqual(['b', 'c']);
  });

  it('reissue gives a conflict a new id, same payload and seq, pending again', () => {
    const out = reissueEntry(log, 'b', 'b2');
    expect(out.reissued).toBe(true);
    expect(out.log.entries[1]).toMatchObject({ id: 'b2', seq: 2, state: 'pending', attempts: 0, payload: { keys: ['k'] } });
    expect(out.log.entries[1]).not.toHaveProperty('lastError');
    expect(ids(nextBatch(out.log, 'srv', 10))).toEqual(['b2', 'c']);
  });

  it('reissue refuses pending, sent, done and missing entries', () => {
    expect(reissueEntry(log, 'c', 'n').reissued).toBe(false);
    expect(reissueEntry(markSent(log, ['c']), 'c', 'n').reissued).toBe(false);
    expect(reissueEntry(log, 'a', 'n').reissued).toBe(false);
    expect(reissueEntry(log, 'missing', 'n')).toEqual({ log, reissued: false });
  });

  it('discard removes pending and conflict entries but never sent or done', () => {
    expect(discardEntry(log, 'b', 'srv').result).toEqual({ removed: true });
    expect(discardEntry(log, 'c', 'srv').result).toEqual({ removed: true });
    expect(discardEntry(log, 'a', 'srv').result).toMatchObject({ removed: false, reason: 'already applied on the server' });
    expect(discardEntry(markSent(log, ['c']), 'c', 'srv').result).toMatchObject({ removed: false, reason: expect.stringMatching(/may already be applied/) });
    expect(discardEntry(log, 'missing', 'srv').result).toMatchObject({ removed: false });
  });

  it('discard removes a quarantined sent entry: it can never go to this server', () => {
    const sentC = markSent(log, ['c']);
    const out = discardEntry(sentC, 'c', 'new-pi');
    expect(out.result).toEqual({ removed: true });
    expect(ids(out.log.entries)).toEqual(['a', 'b']);
  });

  it('discard removes a stale entry', () => {
    const stale = markStale(markSent(log, ['c'], NOW), new Date(NOW.getTime() + STALE_SENT_AFTER_MS + 1));
    expect(stale.entries[2]?.state).toBe('stale');
    expect(discardEntry(stale, 'c', 'srv').result).toEqual({ removed: true });
  });
});

describe('append / claim bookkeeping', () => {
  it('appending an existing id is a no-op (same log object)', () => {
    const log = build([{ id: 'a', keys: ['k'] }]);
    expect(appendEntry(log, cmd(['other']), { id: 'a', now: NOW, serverId: 'srv' })).toBe(log);
  });

  it('markSent stamps firstSentAt once', () => {
    const later = new Date(NOW.getTime() + 1000);
    const log = markSent(markSent(build([{ id: 'a', keys: ['k'] }]), ['a'], NOW), ['a'], later);
    expect(log.entries[0]).toMatchObject({ attempts: 2, firstSentAt: NOW.toISOString() });
  });

  it('restoreClaimed puts claimed entries back as they were, with the error', () => {
    const before = build([{ id: 'a', keys: ['k'] }]);
    const claimed = markSent(before, ['a'], NOW);
    const restored = restoreClaimed(claimed, before.entries, 'mismatch');
    expect(restored.entries[0]).toEqual({ ...before.entries[0], lastError: 'mismatch' });
  });

  it('markStale only touches sent entries past the horizon, falling back to createdAt', () => {
    const log = markSent(build([{ id: 'a', keys: ['1'] }, { id: 'b', keys: ['2'] }, { id: 'c', keys: ['3'] }]), ['a', 'b']);
    const recent = { ...log, entries: log.entries.map((e) => (e.id === 'b' ? { ...e, firstSentAt: new Date(NOW.getTime() + STALE_SENT_AFTER_MS).toISOString() } : e)) };
    const aged = markStale(recent, new Date(NOW.getTime() + STALE_SENT_AFTER_MS + 1));
    expect(aged.entries.map((e) => e.state)).toEqual(['stale', 'sent', 'pending']);
    expect(markStale(log, NOW)).toBe(log);
  });

  it('a stale entry blocks later entries on the same entity', () => {
    const log = markStale(markSent(build([{ id: 'a', keys: ['k'] }, { id: 'b', keys: ['k'] }]), ['a'], NOW), new Date(NOW.getTime() + STALE_SENT_AFTER_MS + 1));
    expect([...blockedIds(log, 'srv')]).toEqual(['b']);
  });
});

describe('toCommand / unsettled', () => {
  it('strips local bookkeeping but keeps entityKeys on the wire', () => {
    const log = build([{ id: 'a', keys: ['k'] }]);
    expect(toCommand(log.entries[0])).toEqual({
      id: 'a',
      kind: 'bucket.assign',
      payload: { keys: ['k'] },
      entityKeys: ['k'],
      createdAt: '2026-11-30T12:00:00.000Z',
      serverId: 'srv',
      schemaVersion: 1,
    });
  });

  it('unsettled lists pending and sent entries for this server', () => {
    const base = build([
      { id: 'a', keys: ['1'] },
      { id: 'b', keys: ['2'] },
      { id: 'x', keys: ['3'], server: 'other' },
    ]);
    const log = applyServerResults(markSent(base, ['a']), [{ id: 'a', status: 'applied' }]);
    expect(ids(unsettled(log, 'srv'))).toEqual(['b']);
  });
});

describe('applied journal', () => {
  const sentAt = new Date('2026-11-30T11:00:00Z');
  const sentLog = (kind: string): OutboxLog =>
    markSent(appendEntry(EMPTY_LOG, cmd(['session:s'], kind), { id: 'a', now: NOW, serverId: 'srv' }), ['a'], sentAt);

  it('moves applied journaled kinds into `applied` with their send window', () => {
    const out = compact(applyServerResults(sentLog('bucket.assign'), [{ id: 'a', status: 'applied' }]), NOW);
    expect(out.entries).toEqual([]);
    expect(out.applied).toEqual([expect.objectContaining({
      id: 'a', kind: 'bucket.assign', serverId: 'srv', firstSentAt: sentAt.toISOString(), appliedAt: NOW.toISOString(),
    })]);
  });

  it('a duplicate counts as applied', () => {
    const out = compact(applyServerResults(sentLog('comparison.record'), [{ id: 'a', status: 'duplicate' }]), NOW);
    expect(out.applied?.map((r) => r.id)).toEqual(['a']);
  });

  it('does not journal kinds no snapshot reads back', () => {
    const out = compact(applyServerResults(sentLog('play.record'), [{ id: 'a', status: 'applied' }]), NOW);
    expect(out.applied ?? []).toEqual([]);
  });

  it('a discarded entry never reaches the journal', () => {
    const conflicted = applyServerResults(sentLog('bucket.assign'), [{ id: 'a', status: 'conflict' }]);
    const discarded = discardEntry(conflicted, 'a', 'srv').log;
    expect(compact(discarded, NOW).applied ?? []).toEqual([]);
  });

  it('ack drops only the named records and keeps the rest', () => {
    const two = compact(applyServerResults(markSent(build([{ id: 'a', keys: ['k'] }, { id: 'b', keys: ['k'] }]), ['a', 'b']), [
      { id: 'a', status: 'applied' }, { id: 'b', status: 'applied' },
    ]), NOW);
    expect(ackApplied(two, ['a']).applied?.map((r) => r.id)).toEqual(['b']);
    expect(ackApplied(two, ['zzz'])).toBe(two);
  });
});

describe('applied sequence + journal cap (round 3)', () => {
  const applyAll = (log: OutboxLog, idList: string[], at: Date = NOW): OutboxLog =>
    compact(applyServerResults(markSent(log, idList, at), idList.map((id) => ({ id, status: 'applied' as const }))), at);
  const many = (n: number, key: (i: number) => string, server = 'srv'): OutboxLog =>
    Array.from({ length: n }, (_, i) => i).reduce(
      (log, i) => appendEntry(log, cmd([key(i)]), { id: `e${i}`, now: NOW, serverId: server }),
      EMPTY_LOG,
    );

  it('stamps each journaled record with a monotonic appliedSeq that survives acks', () => {
    const first = applyAll(build([{ id: 'a', keys: ['session:s'] }]), ['a']);
    expect(first.applied?.[0].appliedSeq).toBe(1);
    expect(appliedMark(first)).toBe(1);
    const acked = ackApplied(first, ['a']);
    expect(appliedMark(acked)).toBe(1);
    const second = applyAll(appendEntry(acked, cmd(['session:s']), { id: 'b', now: NOW, serverId: 'srv' }), ['b']);
    expect(second.applied?.map((r) => r.appliedSeq)).toEqual([2]);
    expect(appliedMark(second)).toBe(2);
  });

  it('at the cap, evicted records leave a coverage-lost mark instead of vanishing silently', () => {
    const base = many(APPLIED_JOURNAL_CAP + 2, (i) => (i < 2 ? 'playlist:7' : 'playlist:8'));
    const out = applyAll(base, base.entries.map((e) => e.id));
    expect(out.applied).toHaveLength(APPLIED_JOURNAL_CAP);
    expect(coverageLost(out, 'srv', 'playlist:7')).toBe(true);
    expect(coverageLost(out, 'srv', 'playlist:8')).toBe(false);
    expect(coverageLost(out, 'other', 'playlist:7')).toBe(false);
  });

  it('a coverage mark clears only for a snapshot fetched after the eviction', () => {
    const base = many(APPLIED_JOURNAL_CAP + 1, (i) => (i === 0 ? 'playlist:7' : 'playlist:8'));
    const out = applyAll(base, base.entries.map((e) => e.id));
    const mark = appliedMark(out);
    expect(coverageLost(clearCoverage(out, 'srv', 'playlist:7', mark - 1), 'srv', 'playlist:7')).toBe(true);
    expect(coverageLost(clearCoverage(out, 'srv', 'playlist:7', mark), 'srv', 'playlist:7')).toBe(false);
  });
});
