import { describe, expect, it } from 'vitest';
import type { Track } from '@music-minion/shared';
import { feedFrom } from './feedFrom';

const t = (id: number): Track => ({ id, title: `t${id}` });

describe('feedFrom', () => {
  it('plays the tapped track and the rest of the list', () => {
    expect(feedFrom([t(1), t(2), t(3)], 2)).toEqual([2, 3]);
  });

  it('finds the track after the list moved it', () => {
    expect(feedFrom([t(3), t(1), t(2)], 1)).toEqual([1, 2]);
  });

  it('plays the track alone once it left the list', () => {
    expect(feedFrom([t(1), t(3)], 2)).toEqual([2]);
  });
});
