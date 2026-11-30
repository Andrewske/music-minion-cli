import { describe, expect, it } from 'vitest';
import {
  INITIAL_RECORDER,
  recoverAfterCrash,
  reducePlayerEvent,
  reducePlayerEvents,
  rebaseActive,
  takeCompleted,
  type PlayerEvent,
} from './playRecorder';

const T0 = Date.parse('2026-11-30T08:00:00Z');
const at = (seconds: number): number => T0 + seconds * 1000;
const iso = (seconds: number): string => new Date(at(seconds)).toISOString();
/** Wall clock + monotonic clock at `seconds` (the monotonic origin is arbitrary). */
const t = (seconds: number): { at: number; mono: number } => ({ at: at(seconds), mono: 5_000 + seconds * 1000 });

const started = (seconds: number, id = 'p1', trackId = 10): PlayerEvent => ({
  type: 'started',
  ...t(seconds),
  id,
  trackId,
  sourceType: 'local',
  playlistId: 425,
  serverId: 'pi-1',
});

const run = (events: PlayerEvent[]) => reducePlayerEvents(INITIAL_RECORDER, events);

describe('reducePlayerEvent', () => {
  it('records a straight play', () => {
    const state = run([started(0), { type: 'ended', ...t(180), reason: 'completed' }]);
    expect(state.active).toBeNull();
    expect(state.completed).toEqual([
      {
        id: 'p1',
        trackId: 10,
        startedAtUtc: iso(0),
        endedAtUtc: iso(180),
        listenedMs: 180_000,
        endReason: 'completed',
        sourceType: 'local',
        playlistId: 425,
        serverId: 'pi-1',
      },
    ]);
  });

  it('excludes paused time', () => {
    const state = run([
      started(0),
      { type: 'paused', ...t(30) },
      { type: 'resumed', ...t(90) },
      { type: 'ended', ...t(120), reason: 'skip' },
    ]);
    expect(state.completed[0]).toMatchObject({ listenedMs: 60_000, endedAtUtc: iso(120), endReason: 'skip' });
  });

  it('excludes buffering time', () => {
    const state = run([
      started(0),
      { type: 'buffering', ...t(10) },
      { type: 'resumed', ...t(14) },
      { type: 'ended', ...t(20), reason: 'completed' },
    ]);
    expect(state.completed[0].listenedMs).toBe(16_000);
  });

  it('a seek adds no time and buffering after it is excluded', () => {
    const state = run([
      started(0),
      { type: 'seeked', ...t(5), positionMs: 150_000 },
      { type: 'buffering', ...t(5) },
      { type: 'resumed', ...t(7) },
      { type: 'ended', ...t(37), reason: 'completed' },
    ]);
    expect(state.completed[0].listenedMs).toBe(35_000);
  });

  it('pausing while buffering stays paused until resumed', () => {
    const state = run([
      started(0),
      { type: 'buffering', ...t(10) },
      { type: 'paused', ...t(12) },
      { type: 'checkpoint', ...t(40), positionMs: 10_000 },
      { type: 'resumed', ...t(50) },
      { type: 'ended', ...t(55), reason: 'stop' },
    ]);
    expect(state.completed[0].listenedMs).toBe(15_000);
  });

  it('a duplicate resume while playing changes nothing', () => {
    const state = run([started(0), { type: 'resumed', ...t(5) }, { type: 'ended', ...t(10), reason: 'completed' }]);
    expect(state.completed[0].listenedMs).toBe(10_000);
  });

  it('a new start closes the previous play as new_play', () => {
    const state = run([started(0), started(42, 'p2', 11), { type: 'ended', ...t(50), reason: 'completed' }]);
    expect(state.completed.map((r) => [r.id, r.endReason, r.listenedMs])).toEqual([
      ['p1', 'new_play', 42_000],
      ['p2', 'completed', 8_000],
    ]);
  });

  it('interrupted closes the play at that moment', () => {
    const state = run([started(0), { type: 'interrupted', ...t(25) }]);
    expect(state.completed[0]).toMatchObject({ endReason: 'interrupted', listenedMs: 25_000, endedAtUtc: iso(25) });
  });

  it('ignores events without an active play', () => {
    const events: PlayerEvent[] = [
      { type: 'paused', ...t(1) },
      { type: 'resumed', ...t(2) },
      { type: 'checkpoint', ...t(3), positionMs: 0 },
      { type: 'ended', ...t(4), reason: 'skip' },
    ];
    expect(run(events)).toEqual(INITIAL_RECORDER);
  });

  it('accrues on the monotonic clock: a wall-clock jump adds or removes nothing', () => {
    const state = run([
      started(10),
      { type: 'checkpoint', at: at(20), mono: t(20).mono, positionMs: 10_000 },
      // Wall clock set back an hour (NTP, timezone fix); 5 s really passed.
      { type: 'checkpoint', at: at(20) - 3_600_000, mono: t(25).mono, positionMs: 15_000 },
      { type: 'ended', at: at(20) - 3_595_000, mono: t(30).mono, reason: 'completed' },
    ]);
    // endedAt = start + monotonic elapsed (20 s), not the jumped wall clock.
    expect(state.completed[0]).toMatchObject({ listenedMs: 20_000, endedAtUtc: iso(30) });
  });

  it('endedAt follows start + monotonic elapsed: a backwards wall jump keeps the span >= listenedMs', () => {
    const state = run([
      started(0),
      // 30 s really pass (monotonic) but the wall clock is set back an hour first.
      { type: 'ended', at: at(30) - 3_600_000, mono: t(30).mono, reason: 'skip' },
    ]);
    const record = state.completed[0];
    expect(record).toMatchObject({ startedAtUtc: iso(0), endedAtUtc: iso(30), listenedMs: 30_000 });
    // web/backend/offline/play.py parse_payload: span >= 0 and listenedMs <= span + 2 s
    // (same payload in web/backend/tests/test_offline_round3.py).
    const span = Date.parse(record?.endedAtUtc ?? '') - Date.parse(record?.startedAtUtc ?? '');
    expect(span).toBeGreaterThanOrEqual(record?.listenedMs ?? Infinity);
  });

  it('paused time counts toward the span but not toward listenedMs', () => {
    const state = run([started(0), { type: 'paused', ...t(10) }, { type: 'resumed', ...t(40) }, { type: 'ended', ...t(50), reason: 'skip' }]);
    expect(state.completed[0]).toMatchObject({ endedAtUtc: iso(50), listenedMs: 20_000 });
  });

  it('never accrues negative time if the monotonic clock is rebased lower', () => {
    const state = run([
      started(0),
      { type: 'checkpoint', ...t(10), positionMs: 10_000 },
      { type: 'checkpoint', at: at(12), mono: 0, positionMs: 12_000 },
    ]);
    expect(state.active?.listenedMs).toBe(10_000);
  });

  it('checkpoints track position and accrued time', () => {
    const state = run([started(0), { type: 'checkpoint', ...t(5), positionMs: 5_000 }]);
    expect(state.active).toMatchObject({ listenedMs: 5_000, accruedUntil: t(5).mono, lastSeenAt: at(5), positionMs: 5_000 });
  });

  it('does not mutate the previous state', () => {
    const before = run([started(0)]);
    reducePlayerEvent(before, { type: 'ended', ...t(9), reason: 'completed' });
    expect(before.active).not.toBeNull();
    expect(before.completed).toEqual([]);
  });
});

describe('takeCompleted', () => {
  it('hands over records and keeps the active play', () => {
    const state = run([started(0), started(10, 'p2')]);
    const { state: next, records } = takeCompleted(state);
    expect(records.map((r) => r.id)).toEqual(['p1']);
    expect(next.completed).toEqual([]);
    expect(next.active?.id).toBe('p2');
  });
});

describe('rebaseActive', () => {
  it('a new runtime keeps listened time, restarts the monotonic base, and follows the native state', () => {
    const before = run([started(0), { type: 'checkpoint', ...t(30), positionMs: 30_000 }]).active;
    const after = before ? rebaseActive(before, { at: at(100), mono: 7 }, false) : null;
    expect(after).toMatchObject({ listenedMs: 30_000, accruedUntil: 7, lastSeenAt: at(100), status: 'paused' });
  });
});

describe('recoverAfterCrash', () => {
  it('ends the play at the last checkpoint with the time listened so far', () => {
    const persisted = run([
      started(0),
      { type: 'paused', ...t(20) },
      { type: 'resumed', ...t(30) },
      { type: 'checkpoint', ...t(65), positionMs: 55_000 },
    ]).active;
    expect(recoverAfterCrash(persisted)).toEqual({
      id: 'p1',
      trackId: 10,
      startedAtUtc: iso(0),
      endedAtUtc: iso(65),
      listenedMs: 55_000,
      endReason: 'interrupted',
      sourceType: 'local',
      playlistId: 425,
      serverId: 'pi-1',
    });
  });

  it('a crash recovery after a backwards wall jump still ends at start + elapsed', () => {
    const persisted = run([
      started(0),
      { type: 'checkpoint', at: at(40) - 3_600_000, mono: t(40).mono, positionMs: 40_000 },
    ]).active;
    expect(recoverAfterCrash(persisted)).toMatchObject({ endedAtUtc: iso(40), listenedMs: 40_000 });
  });

  it('survives a JSON round trip', () => {
    const persisted = run([started(0), { type: 'checkpoint', ...t(5), positionMs: 5_000 }]).active;
    const restored = JSON.parse(JSON.stringify(persisted));
    expect(recoverAfterCrash(restored)?.listenedMs).toBe(5_000);
  });

  it('returns null with nothing persisted', () => {
    expect(recoverAfterCrash(null)).toBeNull();
  });
});
