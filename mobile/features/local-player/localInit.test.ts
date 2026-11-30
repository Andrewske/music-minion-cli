import { describe, expect, it } from 'vitest';
import { createLocalInit } from './localInit';

const gate = (): { promise: Promise<void>; open: () => void } => {
  let open = (): void => undefined;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
};

describe('local player cold start (also headless)', () => {
  it('hydrates the known server id before restoring', async () => {
    const order: string[] = [];
    const prefs = gate();
    const init = createLocalInit({
      hydrateConnectivity: async () => { await prefs.promise; order.push('prefs'); },
      hydrateLibrary: async () => { order.push('library'); },
      restore: async () => { order.push('restore'); },
      onRestoreFailed: () => { order.push('failed'); },
      afterRestore: () => { order.push('after'); },
    });
    const done = init();
    await Promise.resolve();
    expect(order).toEqual([]);
    prefs.open();
    await done;
    expect(order).toEqual(['prefs', 'library', 'restore', 'after']);
  });

  it('a failed hydrate never blocks the restore; runs once', async () => {
    const order: string[] = [];
    const init = createLocalInit({
      hydrateConnectivity: async () => { throw new Error('AsyncStorage unavailable'); },
      hydrateLibrary: async () => undefined,
      restore: async () => { order.push('restore'); throw new Error('bad file'); },
      onRestoreFailed: () => { order.push('failed'); },
      afterRestore: () => { order.push('after'); },
    });
    await Promise.all([init(), init()]);
    expect(order).toEqual(['restore', 'failed', 'after']);
  });
});
