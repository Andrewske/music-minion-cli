/**
 * Crash-safe small files as numbered generations: `<stem>.gen-<n>.json`.
 *
 * expo-file-system can't rename over an existing file (Android `File.move` is
 * `Path.moveTo` without REPLACE_EXISTING), so a temp-file swap must delete the
 * target first and loses the only good copy if the process dies in between.
 * Instead:
 *
 * - write: create generation n+1 (never an existing file), seal it with a
 *   length footer, then delete older generations except the newest older one
 *   that is still complete. The last committed copy is never removed before
 *   its successor exists, and one older copy survives as a fallback in case
 *   the newest one was cut short (the API exposes no fsync).
 * - read: the highest generation whose footer matches and whose text the
 *   caller's `parse` accepts. Read never writes.
 *
 * Files from the old temp-swap scheme (`<name>`, `<name>.tmp`) are read as
 * generations 0 and -1 and disappear on the next writes, so the migration is
 * transparent.
 */

/** One directory, by file name. `write` creates a new file and writes all of `text`. */
export interface DirFs {
  readonly list: () => readonly string[];
  readonly read: (name: string) => Promise<string>;
  readonly write: (name: string, text: string) => void;
  readonly remove: (name: string) => void;
}

/** Throws when `text` is not a usable value; its result is what `readDurable` returns. */
export type Parse<T> = (text: string) => T;

interface Candidate {
  readonly file: string;
  readonly rank: number;
  readonly sealed: boolean;
}

const FOOTER = '\n//durable-length:';
const LEGACY_TEMP_SUFFIX = '.tmp';

export const sealText = (text: string): string => `${text}${FOOTER}${text.length}`;

/** The body of a sealed file, or null when the footer is missing or cut short. */
export const unsealText = (raw: string): string | null => {
  const at = raw.lastIndexOf(FOOTER);
  if (at < 0) return null;
  const body = raw.slice(0, at);
  return raw.slice(at + FOOTER.length) === String(body.length) ? body : null;
};

const stemOf = (name: string): string => (name.endsWith('.json') ? name.slice(0, -'.json'.length) : name);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const generationFile = (name: string, gen: number): string => `${stemOf(name)}.gen-${gen}.json`;

const generationOf = (name: string): ((file: string) => number | null) => {
  const pattern = new RegExp(`^${escapeRegExp(stemOf(name))}\\.gen-(\\d+)\\.json$`);
  return (file) => {
    const match = pattern.exec(file);
    return match ? Number(match[1]) : null;
  };
};

/** Every file holding a copy of `name`, newest first. */
export const candidatesFor = (name: string, files: readonly string[]): Candidate[] => {
  const gen = generationOf(name);
  const gens = files.flatMap((file): Candidate[] => {
    const n = gen(file);
    return n === null ? [] : [{ file, rank: n, sealed: true }];
  });
  const legacy = [
    { file: name, rank: 0, sealed: false },
    { file: `${name}${LEGACY_TEMP_SUFFIX}`, rank: -1, sealed: false },
  ].filter((c) => files.includes(c.file));
  return [...gens, ...legacy].sort((a, b) => b.rank - a.rank);
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: string };

const readOrNull = async (fs: DirFs, file: string): Promise<string | null> => {
  try {
    return await fs.read(file);
  } catch {
    return null; // removed by a concurrent prune since `list`
  }
};

const check = async <T>(fs: DirFs, c: Candidate, parse: Parse<T>): Promise<Checked<T>> => {
  const raw = await readOrNull(fs, c.file);
  if (raw === null) return { ok: false, why: `${c.file}: unreadable` };
  const body = c.sealed ? unsealText(raw) : raw;
  if (body === null) return { ok: false, why: `${c.file}: incomplete (${raw.length} chars)` };
  try {
    return { ok: true, value: parse(body) };
  } catch (err) {
    return { ok: false, why: `${c.file}: ${errorText(err)}` };
  }
};

/** Newest complete copy of `name`; null when no copy exists; throws when every copy is broken. */
export const readDurable = async <T>(fs: DirFs, name: string, parse: Parse<T>): Promise<T | null> => {
  const candidates = candidatesFor(name, fs.list());
  const reasons: string[] = [];
  for (const c of candidates) {
    const checked = await check(fs, c, parse);
    if (checked.ok) return checked.value;
    reasons.push(checked.why);
  }
  if (candidates.length === 0) return null;
  throw new Error(`readDurable(${name}): corrupt, no complete copy: ${reasons.join('; ')}`);
};

/** Delete `older` copies except the newest complete one (kept as a fallback). */
const pruneOlder = async <T>(fs: DirFs, older: readonly Candidate[], parse: Parse<T>): Promise<void> => {
  let kept = false;
  for (const c of older) {
    if (!kept && (await check(fs, c, parse)).ok) kept = true;
    else fs.remove(c.file);
  }
};

/** Receives non-fatal problems (a failed cleanup after a committed write). */
export type Warn = (message: string) => void;

/**
 * Commit `text` as a new generation of `name`, then prune. See the module
 * comment. `parse` decides which older copy is still usable, so it must be
 * the caller's full schema check, not just JSON syntax. Once the new
 * generation is written the write has succeeded: a failing prune only leaves
 * extra files behind, reported through `warn`.
 */
export const writeDurable = async <T>(fs: DirFs, name: string, text: string, parse: Parse<T>, warn?: Warn): Promise<void> => {
  const older = candidatesFor(name, fs.list());
  const gen = Math.max(0, ...older.map((c) => c.rank)) + 1;
  fs.write(generationFile(name, gen), sealText(text));
  try {
    await pruneOlder(fs, older, parse);
  } catch (err) {
    warn?.(`cleanup of older copies of ${name} failed after writing generation ${gen}: ${errorText(err)}`);
  }
};

/** Remove every copy of `name`. */
export const removeDurable = (fs: DirFs, name: string): void => {
  candidatesFor(name, fs.list()).forEach((c) => fs.remove(c.file));
};

/** Accepts any JSON text; for callers that parse it themselves. */
export const jsonText: Parse<string> = (text) => {
  JSON.parse(text);
  return text;
};
