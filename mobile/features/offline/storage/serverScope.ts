/**
 * Prepared snapshots are stored per server: numeric playlist ids and session
 * ids mean nothing on another DB, so a snapshot must never be read (or a
 * command built from it) for a server other than the one it came from.
 * File names carry the server id; reads also check the stamped `serverId`.
 */

export type ReadFile = (name: string) => Promise<unknown>;
export type WriteFile = (name: string, value: unknown) => Promise<void>;
export type DeleteFile = (name: string) => Promise<void>;

export interface RawFiles {
  readonly readFile: ReadFile;
  readonly writeFile: WriteFile;
  readonly deleteFile: DeleteFile;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** `srv-<id>--<name>`; the id is restricted to file-name-safe characters. */
export const serverScopedName = (serverId: string, name: string): string => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(serverId)) throw new Error(`serverScopedName: unsafe server id ${JSON.stringify(serverId)}`);
  return `srv-${serverId}--${name}`;
};

/** The same file API, every name scoped to `serverId`. */
export const scopedFiles = (files: RawFiles, serverId: string): RawFiles => ({
  readFile: (name) => files.readFile(serverScopedName(serverId, name)),
  writeFile: (name, value) => files.writeFile(serverScopedName(serverId, name), value),
  deleteFile: (name) => files.deleteFile(serverScopedName(serverId, name)),
});

/** A stamped snapshot file for `serverId`, or null (absent, unreadable, or stamped for another server). */
export const readForServer = async (read: ReadFile, serverId: string | null, name: string): Promise<unknown> => {
  if (serverId === null) return null;
  const raw = await read(serverScopedName(serverId, name)).catch(() => null);
  return isRecord(raw) && raw.serverId === serverId ? raw : null;
};

export interface LegacyMeta {
  readonly serverId: string;
}

export interface LegacyIndex<M extends LegacyMeta> {
  readonly selection: readonly unknown[] | null;
  readonly meta: Readonly<Record<string, M>>;
}

export interface MigrationSpec<M extends LegacyMeta> {
  readonly indexFile: string;
  readonly parse: (raw: unknown) => LegacyIndex<M>;
  /** Files one meta entry owns (unscoped names). */
  readonly filesOf: (key: string, meta: M) => readonly string[];
  /** Builds a scoped index from the legacy selection + this server's meta. */
  readonly build: (selection: LegacyIndex<M>['selection'], meta: Record<string, M>) => unknown;
}

/** Legacy meta grouped by the server each snapshot was stamped with. */
export const groupByServer = <M extends LegacyMeta>(meta: Readonly<Record<string, M>>): Map<string, Record<string, M>> => {
  const out = new Map<string, Record<string, M>>();
  Object.entries(meta).forEach(([key, m]) => out.set(m.serverId, { ...(out.get(m.serverId) ?? {}), [key]: m }));
  return out;
};

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Copy one legacy file under its scoped name and delete the original only
 * once the copy reads back identical. An unreadable original is left alone
 * (returns false) so a later run can retry; an absent one counts as moved.
 */
const moveFile = async (files: RawFiles, serverId: string, name: string): Promise<boolean> => {
  let value: unknown;
  try {
    value = await files.readFile(name);
  } catch {
    return false;
  }
  if (value === null) return true;
  const target = serverScopedName(serverId, name);
  await files.writeFile(target, value);
  const copy = await files.readFile(target).catch(() => undefined);
  if (!sameJson(copy, value)) return false;
  await files.deleteFile(name);
  return true;
};

/** The legacy index rebuilt for one server, unless that server already has a scoped index (a rerun). */
const writeScopedIndex = async <M extends LegacyMeta>(
  files: RawFiles, spec: MigrationSpec<M>, serverId: string, legacy: LegacyIndex<M>, meta: Record<string, M>,
): Promise<void> => {
  const name = serverScopedName(serverId, spec.indexFile);
  const existing = await files.readFile(name).catch(() => null);
  if (existing === null) await files.writeFile(name, spec.build(legacy.selection, meta));
};

const moveServerFiles = async <M extends LegacyMeta>(files: RawFiles, spec: MigrationSpec<M>, serverId: string, meta: Record<string, M>): Promise<boolean> => {
  let all = true;
  for (const [key, m] of Object.entries(meta)) {
    for (const name of spec.filesOf(key, m)) all = (await moveFile(files, serverId, name)) && all;
  }
  return all;
};

/**
 * One-time move of the unscoped files (index + snapshots) into per-server
 * names. The legacy index is deleted only when every file moved with a
 * verified copy; otherwise it stays and the next hydrate retries the files
 * that are left (a scoped index written by the first run is not replaced).
 * Returns whether it ran.
 */
export const migrateLegacy = async <M extends LegacyMeta>(files: RawFiles, spec: MigrationSpec<M>): Promise<boolean> => {
  const raw = await files.readFile(spec.indexFile).catch(() => null);
  if (raw === null) return false;
  const legacy = spec.parse(raw);
  let complete = true;
  for (const [serverId, meta] of groupByServer(legacy.meta)) {
    complete = (await moveServerFiles(files, spec, serverId, meta)) && complete;
    await writeScopedIndex(files, spec, serverId, legacy, meta);
  }
  if (complete) await files.deleteFile(spec.indexFile);
  return true;
};
