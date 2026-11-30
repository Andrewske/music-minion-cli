/**
 * Playback ownership (offline plan, Decision 3). Exactly one owner drives the
 * single RNTP player. Every switch bumps `generation`; async work stamps the
 * generation it started under and is dropped when it no longer matches.
 */

export type PlaybackOwner = 'server' | 'local';

export interface Ownership {
  readonly owner: PlaybackOwner;
  readonly generation: number;
}

export const INITIAL_OWNERSHIP: Ownership = { owner: 'server', generation: 0 };

/** Always bumps, even local -> local (a new local queue invalidates the old one's items). */
export const switchOwner = (current: Ownership, owner: PlaybackOwner): Ownership => ({
  owner,
  generation: current.generation + 1,
});

export const isCurrentGeneration = (current: Ownership, generation: number): boolean =>
  current.generation === generation;

/**
 * Run `apply` only if ownership hasn't changed since `generation` was taken.
 * Returns whether it ran.
 */
export const applyIfCurrent = (
  read: () => Ownership,
  generation: number,
  apply: () => void,
): boolean => {
  if (!isCurrentGeneration(read(), generation)) return false;
  apply();
  return true;
};
