import { describe, expect, it } from 'vitest';
import { createOwnerRouter } from './ownerRouter';

function gate(): { ready: () => Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((r) => { open = r; });
  return { ready: () => promise, open };
}

describe('createOwnerRouter (cold start: route only after the local restore)', () => {
  it('an event arriving before restore finishes waits, then goes to the restored owner', async () => {
    const g = gate();
    let owner: 'server' | 'local' = 'server'; // in-memory default before restore
    const route = createOwnerRouter(g.ready, () => owner === 'local');
    const seen: string[] = [];
    const routed = route(async () => { seen.push('local'); }, async () => { seen.push('server'); });
    await Promise.resolve();
    expect(seen).toEqual([]);
    owner = 'local'; // the persisted owner, applied by restore
    g.open();
    await routed;
    expect(seen).toEqual(['local']);
  });

  it('a failed init still routes (to whatever owner it left)', async () => {
    const route = createOwnerRouter(() => Promise.reject(new Error('io')), () => false);
    await expect(route(async () => 'local', async () => 'server')).resolves.toBe('server');
  });
});
