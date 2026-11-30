import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileOutboxStorage, parseStoredLog } from './fileStorage';
import { appendEntry } from './outbox';
import { EMPTY_LOG } from './outboxTypes';

// vi.mock is hoisted above these imports.

/** In-memory stand-in for expo-file-system's File/Directory/Paths. */
const fs = vi.hoisted(() => ({ files: new Map<string, string>(), dirs: new Set<string>() }));

vi.mock('expo-file-system', () => {
  const join = (parts: unknown[]): string =>
    parts.map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri)).join('/');
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get exists(): boolean {
      return fs.dirs.has(this.uri) || [...fs.files.keys()].some((k) => k.startsWith(`${this.uri}/`));
    }
    create(): void {
      fs.dirs.add(this.uri);
    }
    list(): { name: string }[] {
      const prefix = `${this.uri}/`;
      return [...fs.files.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(prefix.length) }));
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
      if (fs.files.has(this.uri)) throw new Error('it already exists');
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
  }
  return { File, Directory, Paths: { document: new Directory('doc') } };
});

const DIR = 'doc/offline';
const LEGACY = `${DIR}/outbox.json`;
const LEGACY_TEMP = `${LEGACY}.tmp`;
const log1 = appendEntry(EMPTY_LOG, { kind: 'play.record', payload: { trackId: 1 }, entityKeys: ['track:1'] }, { id: 'a', now: new Date(0), serverId: 's' });
const log2 = appendEntry(log1, { kind: 'play.record', payload: { trackId: 2 }, entityKeys: ['track:2'] }, { id: 'b', now: new Date(0), serverId: 's' });

const names = (): string[] => [...fs.files.keys()].sort();

beforeEach(() => {
  fs.files.clear();
  fs.dirs.clear();
});

describe('file outbox storage', () => {
  it('loads an empty log when no file exists', async () => {
    expect(await createFileOutboxStorage().load()).toEqual(EMPTY_LOG);
  });

  it('round-trips the log as a generation file', async () => {
    await createFileOutboxStorage().save(log1);
    expect(names()).toEqual([`${DIR}/outbox.gen-1.json`]);
    // A fresh adapter = an app restart.
    expect(await createFileOutboxStorage().load()).toEqual(log1);
  });

  it('keeps the newest older copy as a fallback and prunes the rest', async () => {
    const storage = createFileOutboxStorage();
    await storage.save(EMPTY_LOG);
    await storage.save(log1);
    await storage.save(log2);
    expect(names()).toEqual([`${DIR}/outbox.gen-2.json`, `${DIR}/outbox.gen-3.json`]);
    expect(await storage.load()).toEqual(log2);
  });

  it('migrates a legacy outbox.json transparently', async () => {
    fs.files.set(LEGACY, JSON.stringify(log1));
    const storage = createFileOutboxStorage();
    expect(await storage.load()).toEqual(log1);
    await storage.save(log2);
    await storage.save(log2);
    expect(names()).toEqual([`${DIR}/outbox.gen-1.json`, `${DIR}/outbox.gen-2.json`]);
    expect(await storage.load()).toEqual(log2);
  });

  it('reads a complete legacy temp file left by the old delete-then-move swap', async () => {
    fs.files.set(LEGACY_TEMP, JSON.stringify(log1));
    expect(await createFileOutboxStorage().load()).toEqual(log1);
    expect(fs.files.has(LEGACY_TEMP)).toBe(true); // read never writes
  });

  it('throws on a corrupt file instead of dropping commands', async () => {
    fs.files.set(LEGACY, '{"nextSeq": 3, "entries": [');
    await expect(createFileOutboxStorage().load()).rejects.toThrow(/corrupt/);
  });
});

describe('schema-checked generations (round 3)', () => {
  const sealed = (value: unknown): string => {
    const text = JSON.stringify(value);
    return `${text}\n//durable-length:${text.length}`;
  };

  it('a sealed generation that is valid JSON but not an outbox is skipped on read', async () => {
    await createFileOutboxStorage().save(log1);
    fs.files.set(`${DIR}/outbox.gen-2.json`, sealed({ nextSeq: 'x', entries: [] }));
    expect(await createFileOutboxStorage().load()).toEqual(log1);
  });

  it('pruning keeps the newest schema-valid older copy, not a schema-invalid newer one', async () => {
    const storage = createFileOutboxStorage();
    await storage.save(log1);
    fs.files.set(`${DIR}/outbox.gen-2.json`, sealed({ nextSeq: 2, entries: [{ id: 'x' }] }));
    await storage.save(log2);
    expect(names()).toEqual([`${DIR}/outbox.gen-1.json`, `${DIR}/outbox.gen-3.json`]);
  });

  it('round-trips the applied counter and coverage marks', async () => {
    const log = { ...log1, applied: [], appliedCount: 7, coverageLost: [{ serverId: 's', entityKey: 'playlist:1', lostAtMark: 7 }] };
    await createFileOutboxStorage().save(log);
    expect(await createFileOutboxStorage().load()).toEqual(log);
  });
});

describe('parseStoredLog', () => {
  it('rejects malformed shapes and entries', () => {
    expect(() => parseStoredLog({ entries: [] })).toThrow(/unexpected shape/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [{ id: 'x' }] })).toThrow(/entry 0/);
  });

  it('validates every entry field, applied records and coverage marks', () => {
    const good = log1.entries[0];
    expect(() => parseStoredLog({ nextSeq: 2, entries: [{ ...good, state: 'bogus' }] })).toThrow(/entry 0/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [{ ...good, attempts: '1' }] })).toThrow(/entry 0/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [{ ...good, entityKeys: [1] }] })).toThrow(/entry 0/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [], applied: [{ id: 'a' }] })).toThrow(/applied record 0/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [], coverageLost: [{ serverId: 's' }] })).toThrow(/coverage mark 0/);
    expect(() => parseStoredLog({ nextSeq: 2, entries: [], appliedCount: 'x' })).toThrow(/appliedCount/);
  });
});
