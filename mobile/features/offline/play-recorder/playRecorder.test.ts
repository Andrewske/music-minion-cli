import { describe, expect, it } from 'vitest';
import {
  INITIAL_RECORDER,
  recoverAfterCrash,
  reducePlayerEvent,
  reducePlayerEvents,
  takeCompleted,
  type PlayerEvent,
} from './playRecorder';

const T0 = Date.parse('2026-11-30T08:00:00Z');
const at = (seconds: number): number => T0 + seconds * 1000;
const iso = (seconds: number): string => new Date(at(seconds)).toISOString();

const started = (seconds: number, id = 'p1', trackId = 10): PlayerEvent => ({
  type: 'started',
  at: at(seconds),
  id,
  trackId,
  sourceType: 'local',
  playlistId: 425,
});

const run = (events: PlayerEvent[]) => reducePlayerEvents(INITIAL_RECORDER, events);

describe('reducePlayerEvent', () => {
  it('records a straight play', () => {
    const state = run([started(0), { type: 'ended', at: at(180), reason: 'completed' }]);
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
      },
    ]);
  });

  it('excludes paused time', () => {
    const state = run([
      started(0),
      { type: 'paused', at: at(30) },
      { type: 'resumed', at: at(90) },
      { type: 'ended', at: at(120), reason: 'skip' },
    ]);
    expect(state.completed[0]).toMatchObject({ listenedMs: 60_000, endedAtUtc: iso(120), endReason: 'skip' });
  });

  it('excludes buffering time', () => {
    const state = run([
      started(0),
      { type: 'buffering', at: at(10) },
      { type: 'resumed', at: at(14) },
      { type: 'ended', at: at(20), reason: 'completed' },
    ]);
    expect(state.completed[0].listenedMs).toBe(16_000);
  });

  it('a seek adds no time and buffering after it is excluded', () => {
    const state = run([
      started(0),
      { type: 'seeked', at: at(5), positionMs: 150_000 },
      { type: 'buffering', at: at(5) },
      { type: 'resumed', at: at(7) },
      { type: 'ended', at: at(37), reason: 'completed' },
    ]);
    expect(state.completed[0].listenedMs).toBe(35_000);
  });

  it('pausing while buffering stays paused until resumed', () => {
    const state = run([
      started(0),
      { type: 'buffering', at: at(10) },
      { type: 'paused', at: at(12) },
      { type: 'checkpoint', at: at(40), positionMs: 10_000 },
      { type: 'resumed', at: at(50) },
      { type: 'ended', at: at(55), reason: 'stop' },
    ]);
    expect(state.completed[0].listenedMs).toBe(15_000);
  });

  it('a duplicate resume while playing changes nothing', () => {
    const state = run([started(0), { type: 'resumed', at: at(5) }, { type: 'ended', at: at(10), reason: 'completed' }]);
    expect(state.completed[0].listenedMs).toBe(10_000);
  });

  it('a new start closes the previous play as new_play', () => {
    const state = run([started(0), started(42, 'p2', 11), { type: 'ended', at: at(50), reason: 'completed' }]);
    expect(state.completed.map((r) => [r.id, r.endReason, r.listenedMs])).toEqual([
      ['p1', 'new_play', 42_000],
      ['p2', 'completed', 8_000],
    ]);
  });

  it('interrupted closes the play at that moment', () => {
    const state = run([started(0), { type: 'interrupted', at: at(25) }]);
    expect(state.completed[0]).toMatchObject({ endReason: 'interrupted', listenedMs: 25_000, endedAtUtc: iso(25) });
  });

  it('ignores events without an active play', () => {
    const events: PlayerEvent[] = [
      { type: 'paused', at: at(1) },
      { type: 'resumed', at: at(2) },
      { type: 'checkpoint', at: at(3), positionMs: 0 },
      { type: 'ended', at: at(4), reason: 'skip' },
    ];
    expect(run(events)).toEqual(INITIAL_RECORDER);
  });

  it('never accrues negative time when the clock goes backwards', () => {
    const state = run([
      started(10),
      { type: 'checkpoint', at: at(20), positionMs: 10_000 },
      { type: 'checkpoint', at: at(15), positionMs: 11_000 },
      { type: 'ended', at: at(12), reason: 'completed' },
    ]);
    expect(state.completed[0]).toMatchObject({ listenedMs: 10_000, endedAtUtc: iso(20) });
  });

  it('checkpoints track position and accrued time', () => {
    const state = run([started(0), { type: 'checkpoint', at: at(5), positionMs: 5_000 }]);
    expect(state.active).toMatchObject({ listenedMs: 5_000, accruedUntil: at(5), positionMs: 5_000 });
  });

  it('does not mutate the previous state', () => {
    const before = run([started(0)]);
    reducePlayerEvent(before, { type: 'ended', at: at(9), reason: 'completed' });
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

describe('recoverAfterCrash', () => {
  it('ends the play at the last checkpoint with the time listened so far', () => {
    const persisted = run([
      started(0),
      { type: 'paused', at: at(20) },
      { type: 'resumed', at: at(30) },
      { type: 'checkpoint', at: at(65), positionMs: 55_000 },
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
    });
  });

  it('survives a JSON round trip', () => {
    const persisted = run([started(0), { type: 'checkpoint', at: at(5), positionMs: 5_000 }]).active;
    const restored = JSON.parse(JSON.stringify(persisted));
    expect(recoverAfterCrash(restored)?.listenedMs).toBe(5_000);
  });

  it('returns null with nothing persisted', () => {
    expect(recoverAfterCrash(null)).toBeNull();
  });
});
