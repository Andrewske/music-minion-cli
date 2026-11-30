import { describe, expect, it } from 'vitest';
import { readForServer, serverScopedName } from './serverScope';

describe('serverScope', () => {
  it('names files per server and refuses unsafe ids', () => {
    expect(serverScopedName('abc123', 'x.json')).toBe('srv-abc123--x.json');
    expect(() => serverScopedName('../evil', 'x.json')).toThrow(/unsafe/);
  });

  it('reads only a file stamped for the asked server', async () => {
    const files = new Map<string, unknown>([
      [serverScopedName('a', 'p.json'), { serverId: 'a', v: 1 }],
      [serverScopedName('b', 'p.json'), { serverId: 'a', v: 2 }],
    ]);
    const read = async (n: string): Promise<unknown> => files.get(n) ?? null;
    expect(await readForServer(read, 'a', 'p.json')).toEqual({ serverId: 'a', v: 1 });
    expect(await readForServer(read, 'b', 'p.json')).toBeNull();
    expect(await readForServer(read, null, 'p.json')).toBeNull();
  });
});
