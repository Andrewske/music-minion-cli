import { describe, expect, it, vi } from 'vitest';
import type { DirFs } from '../offline/storage/durableFile';

vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: { document: {} } }));

const { createDurableFileStore } = await import('./fileStore');

const memoryFs = (): DirFs & { files: Map<string, string> } => {
  const files = new Map<string, string>();
  return {
    files,
    list: () => [...files.keys()],
    read: async (name) => files.get(name) ?? '',
    write: (name, text) => {
      if (files.has(name)) throw new Error('exists');
      files.set(name, text);
    },
    remove: (name) => {
      files.delete(name);
    },
  };
};

describe('local-player durable file store', () => {
  it('commits each checkpoint synchronously and reads the newest', async () => {
    const fs = memoryFs();
    const store = createDurableFileStore(fs);
    store.write('position.json', '{"ms":1}');
    store.write('position.json', '{"ms":2}');
    expect(await store.read('position.json')).toBe('{"ms":2}');
  });

  it('reads a legacy checkpoint and falls back past a torn generation', async () => {
    const fs = memoryFs();
    fs.files.set('queue.json', '{"q":1}');
    fs.files.set('queue.gen-1.json', '{"q":2');
    expect(await createDurableFileStore(fs).read('queue.json')).toBe('{"q":1}');
  });

  it('returns null (no checkpoint) when absent or every copy is broken', async () => {
    const fs = memoryFs();
    const store = createDurableFileStore(fs);
    expect(await store.read('x.json')).toBeNull();
    fs.files.set('x.json', '{"cut');
    expect(await store.read('x.json')).toBeNull();
  });

  it('remove deletes every copy; a failed write does not throw', () => {
    const fs = memoryFs();
    const store = createDurableFileStore({ ...fs, write: () => { throw new Error('disk full'); } });
    expect(() => store.write('a.json', '{}')).not.toThrow();
    fs.files.set('a.json', '{}');
    fs.files.set('a.gen-3.json', 'x');
    createDurableFileStore(fs).remove('a.json');
    expect(fs.files.size).toBe(0);
  });
});
