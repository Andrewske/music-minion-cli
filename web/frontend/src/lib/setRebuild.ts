import type { SetEntry } from '../api/sets';

/** Previews start here: intros are a poor way to recognize a track. */
export const PREVIEW_START_FRACTION = 0.3;
export const SKIP_MS = 10_000;
export const DEFAULT_BPM_BAND = 6;

/** `m:ss`, or `h:mm:ss` past an hour. */
export function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '--:--';
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Where a returning session picks up: the latest timed entry, else the start. */
export function resumePositionMs(entries: SetEntry[]): number {
  return entries.reduce((latest, e) => Math.max(latest, e.position_ms ?? 0), 0);
}

/** Clamp a seek target into the recording. */
export function clampMs(ms: number, durationMs: number): number {
  const upper = durationMs > 0 ? durationMs : Number.POSITIVE_INFINITY;
  return Math.min(upper, Math.max(0, ms));
}

/** "2021-12" -> "Dec 21", matching the library folder names. */
export function folderLabel(folderMonth: string | null): string {
  if (!folderMonth) return 'undated';
  const [year, month] = folderMonth.split('-').map(Number);
  const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${name} ${String(year).slice(2)}`;
}

/** The set's recording date as a cutoff label, e.g. "on or before Dec 21". */
export function cutoffLabel(recordedOn: string | null): string {
  if (!recordedOn) return 'no date cutoff (set has no recorded_on)';
  return `added on or before ${folderLabel(recordedOn.slice(0, 7))}`;
}
