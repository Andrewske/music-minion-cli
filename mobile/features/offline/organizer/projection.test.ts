import { describe, expect, it } from 'vitest';
import { applyOp, conflictOps, groupBySession, pendingOps, projectSession, appliedOps, toOp } from './projection';
import { appliedRecord, assign, entry, log, session, unassign } from './fixtures';

const ids = (s: ReturnType<typeof session>, bucketId: string): number[] =>
  s.buckets.find((b) => b.id === bucketId)?.track_ids ?? [];

describe('projectSession', () => {
  it('assigns: track leaves unassigned, joins the bucket at the end', () => {
    const view = projectSession(session(), log(assign('b', 2)));
    expect(ids(view, 'b')).toEqual([4, 2]);
    expect(view.unassigned_track_ids).toEqual([1, 3]);
  });

  it('replays in seq order: assign then unassign leaves the track unassigned', () => {
    const view = projectSession(session(), log(assign('a', 1), unassign('a', 1)));
    expect(ids(view, 'a')).toEqual([]);
    expect(view.unassigned_track_ids).toEqual([2, 3, 1]);
  });

  it('unassign then assign ends assigned', () => {
    const view = projectSession(session(), log(unassign('b', 4), assign('b', 4)));
    expect(ids(view, 'b')).toEqual([4]);
    expect(view.unassigned_track_ids).toEqual([1, 2, 3]);
  });

  it('duplicate assigns are idempotent', () => {
    const view = projectSession(session(), log(assign('a', 1), assign('a', 1), assign('a', 1)));
    expect(ids(view, 'a')).toEqual([1]);
    expect(view.unassigned_track_ids).toEqual([2, 3]);
  });

  it('a track in two buckets stays assigned until removed from both', () => {
    const one = projectSession(session(), log(assign('a', 4), unassign('b', 4)));
    expect(ids(one, 'a')).toEqual([4]);
    expect(one.unassigned_track_ids).toEqual([1, 2, 3]);
    const both = projectSession(session(), log(assign('a', 4), unassign('b', 4), unassign('a', 4)));
    expect(both.unassigned_track_ids).toEqual([1, 2, 3, 4]);
  });

  it('conflict and failed entries drop out of the projection', () => {
    const view = projectSession(session(), log(assign('a', 1, 'conflict'), assign('a', 2, 'failed'), assign('b', 3)));
    expect(ids(view, 'a')).toEqual([]);
    expect(ids(view, 'b')).toEqual([4, 3]);
    expect(view.unassigned_track_ids).toEqual([1, 2]);
  });

  it('sent entries still count (result unknown), done ones do not', () => {
    const view = projectSession(session(), log(assign('a', 1, 'sent'), assign('a', 2, 'done')));
    expect(ids(view, 'a')).toEqual([1]);
  });

  it('ignores other sessions, other kinds, bad payloads, unknown buckets and tracks', () => {
    const view = projectSession(session(), log(
      assign('a', 1, 'pending', 'other'),
      entry('play.record', { trackId: 1 }),
      entry('bucket.assign', { sessionId: 's1', bucketId: 'a', trackId: 'x' }),
      assign('zzz', 2),
      assign('a', 999),
    ));
    expect(view).toEqual(session());
  });

  it('returns the base unchanged with no pending entries', () => {
    const base = session();
    expect(projectSession(base, log())).toBe(base);
  });
});

describe('op helpers', () => {
  it('toOp parses organizer entries only', () => {
    expect(toOp(assign('a', 1))?.payload).toEqual({ sessionId: 's1', bucketId: 'a', trackId: 1 });
    expect(toOp(entry('play.record', {}))).toBeNull();
  });

  it('applyOp on a different session is a no-op', () => {
    const op = toOp(assign('a', 1, 'pending', 'other'));
    const base = session();
    expect(op && applyOp(base, op)).toBe(base);
  });

  it('pendingOps sorts by seq; null session = all sessions', () => {
    const later = assign('a', 1);
    const earlier = { ...assign('a', 2), seq: 0 };
    expect(pendingOps(log(later, earlier), 's1').map((o) => o.payload.trackId)).toEqual([2, 1]);
    expect(pendingOps(log(assign('a', 1, 'pending', 'x'), assign('a', 2)), null)).toHaveLength(2);
  });

  it('conflictOps lists conflict/failed for the session', () => {
    expect(conflictOps(log(assign('a', 1, 'conflict'), assign('a', 2, 'failed'), assign('a', 3)), 's1')).toHaveLength(2);
    expect(conflictOps(log(assign('a', 1, 'conflict', 'x')), 's1')).toHaveLength(0);
  });

  it('appliedOps reads organizer ops from applied-journal records only', () => {
    const a = assign('a', 1, 'done');
    const b = unassign('b', 4, 'done');
    const other = { ...appliedRecord(a, 1, 2), id: 'p', kind: 'play.record' };
    expect(appliedOps([appliedRecord(b, 1, 2), other, appliedRecord(a, 1, 2)]).map((o) => o.id)).toEqual([a.id, b.id]);
  });

  it('groupBySession keeps seq order within each session', () => {
    const ops = pendingOps(log(assign('a', 1, 'pending', 'x'), assign('a', 2), assign('a', 3, 'pending', 'x')), null);
    const grouped = groupBySession(ops);
    expect(grouped.get('x')?.map((o) => o.payload.trackId)).toEqual([1, 3]);
    expect(grouped.get('s1')?.map((o) => o.payload.trackId)).toEqual([2]);
  });
});

