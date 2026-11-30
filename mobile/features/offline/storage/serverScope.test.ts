import { describe, expect, it } from 'vitest';
import { migrateLegacy, serverScopedName, type MigrationSpec, type RawFiles } from './serverScope';

interface Meta { readonly serverId: string; readonly id: string }
interface Index { readonly selection: readonly unknown[] | null; readonly meta: Record<string, Meta> }

const SPEC: MigrationSpec<Meta> = {
  indexFile: 'index.json',
  parse: (raw) => raw as Index,
  filesOf: (key) => [`file-${key}.json`],
  build: (selection, meta) => ({ selection, meta }),
};

/** In-memory files; names in `broken` throw on read (corrupt / unreadable). */
const memFiles = (init: Record<string, unknown>, broken: Set<string> = new Set()): RawFiles & { files: Map<string, unknown> } => {
  const files = new Map(Object.entries(init));
  return {
    files,
    readFile: async (name) => {
      if (broken.has(name)) throw new Error(`corrupt ${name}`);
      return files.has(name) ? files.get(name) : null;
    },
    writeFile: async (name, value) => { files.set(name, value); },
    deleteFile: async (name) => { files.delete(name); },
  };
};

const legacyIndex: Index = { selection: ['a', 'b'], meta: { a: { serverId: 'S', id: 'a' }, b: { serverId: 'S', id: 'b' } } };

describe('migrateLegacy', () => {
  it('moves readable files and deletes the legacy index', async () => {
    const fs = memFiles({ 'index.json': legacyIndex, 'file-a.json': { v: 'a' }, 'file-b.json': { v: 'b' } });
    await migrateLegacy(fs, SPEC);
    expect(fs.files.get(serverScopedName('S', 'file-a.json'))).toEqual({ v: 'a' });
    expect(fs.files.has('file-a.json')).toBe(false);
    expect(fs.files.has('index.json')).toBe(false);
  });

  it('keeps an unreadable legacy file (and the legacy index, so it retries) until a verified copy exists', async () => {
    const broken = new Set(['file-b.json']);
    const fs = memFiles({ 'index.json': legacyIndex, 'file-a.json': { v: 'a' }, 'file-b.json': 'raw bytes' }, broken);
    await migrateLegacy(fs, SPEC);
    expect(fs.files.has('file-b.json')).toBe(true);
    expect(fs.files.has(serverScopedName('S', 'file-b.json'))).toBe(false);
    expect(fs.files.has('index.json')).toBe(true);
    expect(fs.files.has('file-a.json')).toBe(false); // the readable one moved
    // The scoped index changes; a rerun must not clobber it with the legacy one.
    await fs.writeFile(serverScopedName('S', 'index.json'), { selection: ['a'], meta: {} });
    broken.clear();
    await migrateLegacy(fs, SPEC);
    expect(fs.files.get(serverScopedName('S', 'file-b.json'))).toBe('raw bytes');
    expect(fs.files.has('file-b.json')).toBe(false);
    expect(fs.files.has('index.json')).toBe(false);
    expect(fs.files.get(serverScopedName('S', 'index.json'))).toEqual({ selection: ['a'], meta: {} });
  });

  it('does not delete the legacy file when the copy does not read back the same', async () => {
    const fs = memFiles({ 'index.json': legacyIndex, 'file-a.json': { v: 'a' }, 'file-b.json': { v: 'b' } });
    const lossy: RawFiles = { ...fs, writeFile: async (name, value) => { fs.files.set(name, name.includes('file-a') ? { v: 'torn' } : value); } };
    await migrateLegacy(lossy, SPEC);
    expect(fs.files.get('file-a.json')).toEqual({ v: 'a' });
    expect(fs.files.has('index.json')).toBe(true);
  });
});
