/**
 * Atomic JSON files under `Paths.document/offline/`, shared by the outbox log
 * and the prepared snapshots.
 *
 * Write = temp file, then delete target + move. expo-file-system's `move`
 * refuses an existing target, so there is a short window with only the temp
 * file on disk; `readJsonFile` recovers from that by reading the temp file
 * when the target is missing (the temp file is complete by then: it is only
 * moved after a full write).
 */
import { Directory, File, Paths } from 'expo-file-system';

export const OFFLINE_DIR = 'offline';

const offlineDir = (): Directory => new Directory(Paths.document, OFFLINE_DIR);

const ensureDir = (): Directory => {
  const dir = offlineDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
};

const fileFor = (name: string): File => new File(offlineDir(), name);
const tempFor = (name: string): File => new File(offlineDir(), `${name}.tmp`);

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Parsed JSON from `name` (or its temp file after an interrupted swap); null when absent. */
export async function readJsonFile(name: string): Promise<unknown> {
  const target = fileFor(name);
  const source = target.exists ? target : tempFor(name);
  if (!source.exists) return null;
  const text = await source.text();
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`readJsonFile(${OFFLINE_DIR}/${name}): corrupt JSON (${text.length} chars): ${errorText(err)}`);
  }
}

/** Replace `name` with `value` as JSON; never leaves a truncated target. */
export async function writeJsonFile(name: string, value: unknown): Promise<void> {
  ensureDir();
  const tmp = tempFor(name);
  if (tmp.exists) tmp.delete();
  tmp.create();
  tmp.write(JSON.stringify(value));
  const target = fileFor(name);
  if (target.exists) target.delete();
  tmp.move(target);
}

export async function deleteJsonFile(name: string): Promise<void> {
  [fileFor(name), tempFor(name)].forEach((f) => {
    if (f.exists) f.delete();
  });
}
