import { describe, expect, it } from 'vitest';
import {
  appendEntry,
  applyServerResults,
  blockedIds,
  compact,
  discardEntry,
  markSent,
  nextBatch,
  quarantined,
  retryEntry,
  toCommand,
  unsettled,
} from './outbox';
import { EMPTY_LOG, type OutboxCommandInput, type OutboxLog } from './outboxTypes';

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

  it('does not reuse seqs after compaction', () => {
    const log = build([{ id: 'a', keys: ['k'] }]);
    const done = compact(applyServerResults(markSent(log, ['a']), [{ id: 'a', status: 'applied' }]));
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
    expect(ids(compact(log).entries)).toEqual(['b', 'c']);
  });

  it('retry turns a conflict back into pending', () => {
    const retried = retryEntry(log, 'b');
    expect(retried.entries[1].state).toBe('pending');
    expect(ids(nextBatch(retried, 'srv', 10))).toEqual(['b', 'c']);
  });

  it('retry leaves non-blocking entries alone', () => {
    expect(retryEntry(log, 'c')).toEqual(log);
  });

  it('discard removes pending and conflict entries but never sent or done', () => {
    expect(discardEntry(log, 'b').removed).toBe(true);
    expect(discardEntry(log, 'c').removed).toBe(true);
    expect(discardEntry(log, 'a').removed).toBe(false);
    expect(discardEntry(markSent(log, ['c']), 'c').removed).toBe(false);
    expect(discardEntry(log, 'missing').removed).toBe(false);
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
