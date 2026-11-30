import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileOutboxStorage, parseStoredLog } from './fileStorage';
import { appendEntry } from './outbox';
import { EMPTY_LOG } from './outboxTypes';

// vi.mock is hoisted above these imports.

/** In-memory stand-in for expo-file-system's File/Directory/Paths. */
const fs = vi.hoisted(() => ({ files: new Map<string, string>(), dirs: new Set<string>(), failMove: false }));

vi.mock('expo-file-system', () => {
  const join = (parts: unknown[]): string =>
    parts.map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri)).join('/');
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists(): boolean {
      return fs.dirs.has(this.uri);
    }
    create(): void {
      fs.dirs.add(this.uri);
    }
  }
  class File {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists(): boolean {
      return fs.files.has(this.uri);
    }
    create(): void {
      fs.files.set(this.uri, '');
    }
    write(text: string): void {
      fs.files.set(this.uri, text);
    }
    async text(): Promise<string> {
      return fs.files.get(this.uri) ?? '';
    }
    delete(): void {
      fs.files.delete(this.uri);
    }
    move(dest: File): void {
      if (fs.failMove) throw new Error('disk full');
      if (fs.files.has(dest.uri)) throw new Error('destination exists');
      fs.files.set(dest.uri, fs.files.get(this.uri) ?? '');
      fs.files.delete(this.uri);
      this.uri = dest.uri;
    }
  }
  return { File, Directory, Paths: { document: new Directory('doc') } };
});

const TARGET = 'doc/offline/outbox.json';
const TEMP = `${TARGET}.tmp`;
const log1 = appendEntry(EMPTY_LOG, { kind: 'play.record', payload: { trackId: 1 }, entityKeys: ['track:1'] }, { id: 'a', now: new Date(0), serverId: 's' });

beforeEach(() => {
  fs.files.clear();
  fs.dirs.clear();
  fs.failMove = false;
});

describe('file outbox storage', () => {
  it('loads an empty log when no file exists', async () => {
    expect(await createFileOutboxStorage().load()).toEqual(EMPTY_LOG);
  });

  it('round-trips the log and leaves no temp file', async () => {
    const storage = createFileOutboxStorage();
    await storage.save(log1);
    expect(fs.files.has(TEMP)).toBe(false);
    // A fresh adapter = an app restart.
    expect(await createFileOutboxStorage().load()).toEqual(log1);
  });

  it('overwrites an existing file', async () => {
    const storage = createFileOutboxStorage();
    await storage.save(EMPTY_LOG);
    await storage.save(log1);
    expect(await storage.load()).toEqual(log1);
  });

  it('recovers from the temp file when a crash hit between delete and move', async () => {
    const storage = createFileOutboxStorage();
    await storage.save(EMPTY_LOG);
    fs.failMove = true;
    await expect(storage.save(log1)).rejects.toThrow('disk full');
    expect(fs.files.has(TARGET)).toBe(false);
    expect(await storage.load()).toEqual(log1);
  });

  it('throws on a corrupt file instead of dropping commands', async () => {
    fs.files.set(TARGET, '{"nextSeq": 3, "entries": [');
    await expect(createFileOutboxStorage().load()).rejects.toThrow(/corrupt JSON/);
  });
});

describe('parseStoredLog', () => {
  it('rejects malformed shapes and entries', () => {
    expect(() => parseStoredLog({ entries: [] })).toThrow(/unexpected shape/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [{ id: 'x' }] })).toThrow(/entry 0/);
  });
});
