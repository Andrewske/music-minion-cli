import { describe, expect, it } from 'vitest';
import { SEEK_SETTLE_MS, clampToDuration, effectiveDurationSec, playbackPositionSec, progressFraction, readsStoreClock, awaitingNativeLength } from './progress';

const base = { isThisDeviceActive: false, localPositionSec: 0, remotePositionMs: 0, durationSec: 300 };

describe('playbackPositionSec', () => {
  it('uses RNTP position when this device plays', () => {
    expect(playbackPositionSec({ ...base, isThisDeviceActive: true, localPositionSec: 12.5, remotePositionMs: 90000 })).toBe(12.5);
  });

  it('uses the store position when another device plays', () => {
    expect(playbackPositionSec({ ...base, remotePositionMs: 90000 })).toBe(90);
  });

  it('clamps negative and non-finite values to 0', () => {
    expect(playbackPositionSec({ ...base, remotePositionMs: -500 })).toBe(0);
    expect(playbackPositionSec({ ...base, isThisDeviceActive: true, localPositionSec: Number.NaN })).toBe(0);
  });

  it('stops a stale remote extrapolation at the track end', () => {
    // Device-check repro: 15:39 elapsed on a 2:13 track.
    expect(playbackPositionSec({ ...base, remotePositionMs: 939_000, durationSec: 133 })).toBe(133);
  });

  it('clamps the local position to the duration too', () => {
    expect(playbackPositionSec({ ...base, isThisDeviceActive: true, localPositionSec: 134, durationSec: 133 })).toBe(133);
  });

  it('passes the position through when the duration is unknown', () => {
    expect(playbackPositionSec({ ...base, remotePositionMs: 939_000, durationSec: undefined })).toBe(939);
    expect(playbackPositionSec({ ...base, remotePositionMs: 939_000, durationSec: 0 })).toBe(939);
  });
});

describe('readsStoreClock', () => {
  it('always reads the store for a remote device', () => {
    expect(readsStoreClock(false, 60_000)).toBe(true);
  });

  it('reads the store locally only just after a seek', () => {
    expect(readsStoreClock(true, 200)).toBe(true);
    expect(readsStoreClock(true, SEEK_SETTLE_MS)).toBe(false);
    expect(readsStoreClock(true, 60_000)).toBe(false);
  });

  it('ignores a seek stamp from the future (clock skew)', () => {
    expect(readsStoreClock(true, -50)).toBe(false);
  });
});

describe('clampToDuration', () => {
  it('caps at a known duration and leaves shorter positions alone', () => {
    expect(clampToDuration(200, 120)).toBe(120);
    expect(clampToDuration(60, 120)).toBe(60);
  });

  it('ignores unusable durations', () => {
    expect(clampToDuration(60, Number.NaN)).toBe(60);
    expect(clampToDuration(60, -1)).toBe(60);
  });
});

describe('progressFraction', () => {
  it('divides position by duration', () => {
    expect(progressFraction(30, 120)).toBe(0.25);
  });

  it('clamps to 0..1', () => {
    expect(progressFraction(200, 120)).toBe(1);
    expect(progressFraction(-5, 120)).toBe(0);
  });

  it('is 0 without a usable duration', () => {
    expect(progressFraction(30, undefined)).toBe(0);
    expect(progressFraction(30, 0)).toBe(0);
    expect(progressFraction(Number.POSITIVE_INFINITY, 120)).toBe(0);
  });
});

describe('effectiveDurationSec', () => {
  it('prefers the track duration', () => {
    expect(effectiveDurationSec(240, 239.8)).toBe(240);
  });

  it("falls back to RNTP's duration when the track has none", () => {
    expect(effectiveDurationSec(undefined, 239.8)).toBe(239.8);
    expect(effectiveDurationSec(0, 239.8)).toBe(239.8);
    expect(effectiveDurationSec(null, 239.8)).toBe(239.8);
  });

  it('is unknown when neither is usable', () => {
    expect(effectiveDurationSec(undefined, 0)).toBeUndefined();
    expect(effectiveDurationSec(0, Number.NaN)).toBeUndefined();
    expect(effectiveDurationSec(undefined, undefined)).toBeUndefined();
  });
});

describe('awaitingNativeLength', () => {
  it('waits while the audio is here and neither length is known', () => {
    expect(awaitingNativeLength(true, undefined, 0)).toBe(true);
  });

  it('stops once RNTP reports a length', () => {
    expect(awaitingNativeLength(true, undefined, 160)).toBe(false);
  });

  it('never waits when the track carries its own length', () => {
    expect(awaitingNativeLength(true, 160, 0)).toBe(false);
  });

  it('never waits for audio on another device', () => {
    expect(awaitingNativeLength(false, undefined, 0)).toBe(false);
  });
});
