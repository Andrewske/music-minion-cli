import { describe, expect, it } from 'vitest';
import {
  candidatesFor,
  generationFile,
  jsonText,
  readDurable,
  removeDurable,
  sealText,
  unsealText,
  writeDurable,
  type DirFs,
} from './durableFile';

/**
 * In-memory directory that can "crash" after a number of mutating steps. A
 * crash during `write` leaves a truncated file, like process death mid-write.
 */
interface CrashFs extends DirFs {
  readonly files: Map<string, string>;
  /** Mutating steps (write/remove) allowed before the crash; null = never. */
  budget: number | null;
}

const CRASH = 'simulated crash';

const spend = (fs: CrashFs): boolean => {
  if (fs.budget === null) return true;
  if (fs.budget === 0) return false;
  fs.budget -= 1;
  return true;
};

const crashFs = (): CrashFs => {
  const fs: CrashFs = {
    files: new Map(),
    budget: null,
    list: () => [...fs.files.keys()],
    read: async (name) => {
      const text = fs.files.get(name);
      if (text === undefined) throw new Error(`ENOENT ${name}`);
      return text;
    },
    write: (name, text) => {
      if (fs.files.has(name)) throw new Error(`exists ${name}`);
      if (!spend(fs)) {
        fs.files.set(name, text.slice(0, Math.floor(text.length / 2)));
        throw new Error(CRASH);
      }
      fs.files.set(name, text);
    },
    remove: (name) => {
      if (!spend(fs)) throw new Error(CRASH);
      fs.files.delete(name);
    },
  };
  return fs;
};

const parseObj = (text: string): unknown => JSON.parse(text) as unknown;
const save = (fs: DirFs, value: unknown): Promise<void> => writeDurable(fs, 'log.json', JSON.stringify(value), parseObj);
const load = (fs: DirFs): Promise<unknown> => readDurable(fs, 'log.json', parseObj);
const restart = (fs: CrashFs): CrashFs => {
  fs.budget = null;
  return fs;
};

describe('seal', () => {
  it('round-trips and rejects every truncation', () => {
    const text = JSON.stringify({ a: [1, 2, 3], s: 'x' });
    const sealed = sealText(text);
    expect(unsealText(sealed)).toBe(text);
    for (let cut = 0; cut < sealed.length; cut += 1) expect(unsealText(sealed.slice(0, cut))).toBeNull();
  });
});

describe('candidatesFor', () => {
  it('ranks generations above the legacy file and its temp, ignoring other names', () => {
    const files = ['log.json.tmp', 'log.json', 'log.gen-2.json', 'log.gen-10.json', 'other.gen-99.json', 'log.gen-x.json'];
    expect(candidatesFor('log.json', files).map((c) => c.file)).toEqual(['log.gen-10.json', 'log.gen-2.json', 'log.json', 'log.json.tmp']);
  });

  it('escapes regex characters in names', () => {
    expect(candidatesFor('a+b.json', ['aab.gen-1.json', 'a+b.gen-1.json']).map((c) => c.file)).toEqual(['a+b.gen-1.json']);
  });
});

describe('writeDurable / readDurable', () => {
  it('null when nothing was written; round-trips otherwise', async () => {
    const fs = crashFs();
    expect(await load(fs)).toBeNull();
    await save(fs, { v: 1 });
    expect(await load(fs)).toEqual({ v: 1 });
  });

  it('keeps exactly the new generation plus one older complete copy', async () => {
    const fs = crashFs();
    for (const v of [1, 2, 3, 4]) await save(fs, { v });
    expect([...fs.files.keys()].sort()).toEqual([generationFile('log.json', 3), generationFile('log.json', 4)]);
  });

  it('read never writes', async () => {
    const fs = crashFs();
    await save(fs, { v: 1 });
    fs.budget = 0; // any write or remove would throw
    expect(await load(fs)).toEqual({ v: 1 });
  });

  it('throws when every copy is corrupt (an outbox must not silently empty)', async () => {
    const fs = crashFs();
    fs.files.set('log.json', '{"broken":');
    fs.files.set('log.gen-1.json', '{"cut');
    await expect(load(fs)).rejects.toThrow(/corrupt, no complete copy/);
  });

  // Every crash point of a write: before/while writing the new generation,
  // and at each prune step. After restart the reader must see the old or the
  // new value, never nothing.
  it.each([0, 1, 2, 3])('a crash after %i mutating steps loses at most the in-flight write', async (steps) => {
    const fs = crashFs();
    await save(fs, { v: 1 });
    await save(fs, { v: 2 });
    fs.budget = steps;
    const outcome = await save(fs, { v: 3 }).then(() => 'ok', (e: Error) => e.message);
    restart(fs);
    const value = await load(fs);
    if (outcome === CRASH && steps === 0) expect(value).toEqual({ v: 2 });
    else expect(value).toEqual({ v: 3 });
  });

  it('a crash during recovery (the next write after a torn one) still keeps a good copy', async () => {
    const fs = crashFs();
    await save(fs, { v: 1 });
    fs.budget = 0;
    await expect(save(fs, { v: 2 })).rejects.toThrow(CRASH); // torn gen-2
    restart(fs);
    expect(await load(fs)).toEqual({ v: 1 });
    fs.budget = 0;
    await expect(save(fs, { v: 3 })).rejects.toThrow(CRASH); // torn gen-3 too
    restart(fs);
    expect(await load(fs)).toEqual({ v: 1 });
    fs.budget = 2; // write gen-4, then a failure mid-prune: the write itself committed
    await expect(save(fs, { v: 4 })).resolves.toBeUndefined();
    restart(fs);
    expect(await load(fs)).toEqual({ v: 4 });
    await save(fs, { v: 5 });
    expect([...fs.files.keys()].sort()).toEqual([generationFile('log.json', 4), generationFile('log.json', 5)]);
  });

  it('migrates the legacy temp-swap files: read old, then prune them away', async () => {
    const fs = crashFs();
    fs.files.set('log.json', JSON.stringify({ v: 'legacy' }));
    fs.files.set('log.json.tmp', '{"v":"half');
    expect(await load(fs)).toEqual({ v: 'legacy' });
    await save(fs, { v: 1 });
    expect([...fs.files.keys()].sort()).toEqual(['log.gen-1.json', 'log.json']);
    await save(fs, { v: 2 });
    expect([...fs.files.keys()].sort()).toEqual(['log.gen-1.json', 'log.gen-2.json']);
  });

  it('the old swap crash state (target deleted, temp complete) is still readable', async () => {
    const fs = crashFs();
    fs.files.set('log.json.tmp', JSON.stringify({ v: 'tmp' }));
    expect(await load(fs)).toEqual({ v: 'tmp' });
  });

  it('a prune failure after the new generation is written is success with a warning', async () => {
    const fs = crashFs();
    await save(fs, { v: 1 });
    await save(fs, { v: 2 });
    const warnings: string[] = [];
    fs.budget = 1; // the write succeeds, the first remove throws
    await expect(writeDurable(fs, 'log.json', JSON.stringify({ v: 3 }), parseObj, (w) => warnings.push(w))).resolves.toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/cleanup.*log\.json.*simulated crash/)]);
    restart(fs);
    expect(await load(fs)).toEqual({ v: 3 });
  });

  it('a failed write of the new generation still rejects', async () => {
    const fs = crashFs();
    await save(fs, { v: 1 });
    fs.budget = 0;
    await expect(save(fs, { v: 2 })).rejects.toThrow(CRASH);
  });

  it('removeDurable removes every copy', async () => {
    const fs = crashFs();
    fs.files.set('log.json', '{}');
    await save(fs, { v: 1 });
    await save(fs, { v: 2 });
    removeDurable(fs, 'log.json');
    expect(fs.files.size).toBe(0);
  });

  it('jsonText validates without changing the text', () => {
    expect(jsonText('{"a":1}')).toBe('{"a":1}');
    expect(() => jsonText('{"a":')).toThrow();
  });
});
