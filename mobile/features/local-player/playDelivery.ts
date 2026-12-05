/**
 * Completed plays -> outbox, without ever losing one (offline plan Phase 3).
 *
 * A finished play stays in `session.recorder.completed`, which is persisted in
 * the play checkpoint with the active play, until the outbox append for it
 * resolves. The append uses the play's own id as the outbox id (a retry is
 * idempotent), a per-play entity key (one bad play never blocks the rest) and
 * the server identity captured when the play started. A rejected append (a
 * headless runtime with no server id yet, an IO error) keeps the play for the
 * next attempt: the next start, or the server becoming reachable.
 */
import { rebaseActive, recoverAfterCrash } from '../offline/play-recorder/playRecorder';
import type { PlayRecord } from '../offline/play-recorder/playRecorder';
import { dropDelivered, toPayload, withRestored } from './recorderSession';
import { ACTIVE_PLAY_FILE, serializeCheckpoint } from './persistence';
import type { PlayCheckpoint } from './persistence';
import { get, patch, patchRuntime, stampOf } from './driverCore';
import type { LocalDriverDeps } from './driverCore';

export const PLAY_COMMAND = 'play.record';

export const playEntityKey = (playId: string): string => `play:${playId}`;

/** Write the active play and every undelivered play. Synchronous on disk (durableFile). */
export function persistCheckpoint(deps: LocalDriverDeps): void {
  const { session } = get(deps);
  const checkpoint: PlayCheckpoint = { itemId: session.itemId, active: session.recorder.active, completed: session.recorder.completed };
  deps.files.write(ACTIVE_PLAY_FILE, serializeCheckpoint(checkpoint));
}

const setDelivering = (deps: LocalDriverDeps, update: (ids: readonly string[]) => readonly string[]): void =>
  patchRuntime(deps, { delivering: update(get(deps).runtime.delivering) });

async function deliverOne(deps: LocalDriverDeps, record: PlayRecord): Promise<void> {
  const opts = record.serverId ? { id: record.id, serverId: record.serverId } : { id: record.id };
  try {
    await deps.enqueueCommand(PLAY_COMMAND, toPayload(record), [playEntityKey(record.id)], opts);
    patch(deps, { session: dropDelivered(get(deps).session, record.id) });
    patchRuntime(deps, { deliveryError: null });
    persistCheckpoint(deps);
  } catch (e) {
    const cause = e instanceof Error ? e.message : String(e);
    patchRuntime(deps, { deliveryError: `play ${record.id} (track ${record.trackId}) not appended to the outbox: ${cause}` });
  } finally {
    setDelivering(deps, (ids) => ids.filter((id) => id !== record.id));
  }
}

/**
 * Append every undelivered play that isn't already in flight. Never rejects;
 * the checkpoint is written first so the plays are on disk before any await.
 */
export async function deliverPlays(deps: LocalDriverDeps): Promise<void> {
  persistCheckpoint(deps);
  const busy = new Set(get(deps).runtime.delivering);
  const due = get(deps).session.recorder.completed.filter((r) => !busy.has(r.id));
  if (due.length === 0) return;
  setDelivering(deps, (ids) => [...ids, ...due.map((r) => r.id)]);
  await Promise.all(due.map((r) => deliverOne(deps, r)));
}

/**
 * Cold start: load the checkpoint's plays. The active play continues only if
 * the native player still plays the very item it belongs to (`survivingItemId`);
 * otherwise it ends at its last checkpoint. Delivery is the caller's job.
 */
export function restorePlays(deps: LocalDriverDeps, checkpoint: PlayCheckpoint, survivingItemId: string | null): void {
  const { active } = checkpoint;
  const keep = active !== null && survivingItemId !== null && checkpoint.itemId === survivingItemId;
  const crashed = keep ? null : recoverAfterCrash(active);
  const completed = crashed ? [...checkpoint.completed, crashed] : checkpoint.completed;
  const resumed = keep && active ? rebaseActive(active, stampOf(deps), deps.rntp.isPlaying()) : null;
  patch(deps, { session: withRestored(get(deps).session, completed, resumed, keep ? survivingItemId : null) });
  persistCheckpoint(deps);
}
