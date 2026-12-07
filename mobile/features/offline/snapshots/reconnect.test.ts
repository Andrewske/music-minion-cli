import { describe, expect, it } from 'vitest';
import { drainThenRefresh } from './reconnect';

describe('drainThenRefresh', () => {
  it('starts no refresh before the drain has finished', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const drained = new Promise<void>((r) => { release = r; });
    const run = drainThenRefresh(async () => { await drained; order.push('drain'); }, [
      async () => { order.push('playlists'); },
      async () => { order.push('sessions'); },
    ]);
    await Promise.resolve();
    expect(order).toEqual([]);
    release();
    await run;
    expect(order).toEqual(['drain', 'playlists', 'sessions']);
  });

  it('still refreshes after a failed drain', async () => {
    const order: string[] = [];
    await drainThenRefresh(async () => { throw new Error('offline'); }, [async () => { order.push('refresh'); }]);
    expect(order).toEqual(['refresh']);
  });
});
