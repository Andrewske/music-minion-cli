import { describe, expect, it } from 'vitest';
import type { SetEntry } from '../api/sets';
import { clampMs, cutoffLabel, folderLabel, formatMs, resumePositionMs } from './setRebuild';

const entry = (position_ms: number | null): SetEntry => ({
  track_id: 1, position: 0, position_ms, title: 't', artist: 'a', bpm: null, genre: null, duration: null, comment_supported: true,
});

describe('setRebuild helpers', () => {
  it('formats times under and over an hour', () => {
    expect(formatMs(0)).toBe('0:00');
    expect(formatMs(65_400)).toBe('1:05');
    expect(formatMs(3_725_000)).toBe('1:02:05');
    expect(formatMs(null)).toBe('--:--');
  });

  it('resumes at the latest timed entry', () => {
    expect(resumePositionMs([])).toBe(0);
    expect(resumePositionMs([entry(5000), entry(null), entry(90_000)])).toBe(90_000);
  });

  it('clamps seeks into the recording', () => {
    expect(clampMs(-5, 1000)).toBe(0);
    expect(clampMs(5000, 1000)).toBe(1000);
    expect(clampMs(5000, 0)).toBe(5000);
  });

  it('labels folder months like the library folders', () => {
    expect(folderLabel('2021-12')).toBe('Dec 21');
    expect(folderLabel(null)).toBe('undated');
    expect(cutoffLabel('2021-12-10')).toBe('added on or before Dec 21');
  });
});
