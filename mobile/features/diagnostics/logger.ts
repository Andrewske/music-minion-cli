/**
 * Central place for non-fatal warnings from background code (storage
 * cleanup, discarded refreshes). Keeps the last few in memory for a future
 * diagnostics screen and mirrors them to the dev console.
 */
export interface LogLine {
  readonly at: number;
  readonly scope: string;
  readonly message: string;
}

const MAX_LINES = 50;
let lines: readonly LogLine[] = [];

export const logWarning = (scope: string, message: string): void => {
  lines = [...lines, { at: Date.now(), scope, message }].slice(-MAX_LINES);
  if (typeof __DEV__ !== 'undefined' && __DEV__) console.warn(`[${scope}] ${message}`);
};

/** Recent warnings, oldest first. */
export const recentWarnings = (): readonly LogLine[] => lines;
