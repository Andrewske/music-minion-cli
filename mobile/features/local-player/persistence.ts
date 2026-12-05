/**
 * Local player persistence (Decision 3): the queue file is rewritten on
 * every queue/owner change, the position file every 5 s while playing (and
 * on pause, seek and transitions), the play checkpoint at each recorder
 * change. Tracks are stored with the queue so a restore never needs the
 * network or a prepared snapshot.
 *
 * The play checkpoint holds the active play AND every completed play not yet
 * appended to the outbox, so a play survives process death and a failed
 * append until a durable append succeeds.
 */
import type { PlayContext, Track } from '@music-minion/shared';
import { fromPersisted, toPersisted } from '../offline/local-queue/localQueue';
import type { LocalQueue } from '../offline/local-queue/localQueue';
import type { ActivePlay, EndReason, PlayRecord } from '../offline/play-recorder/playRecorder';
import type { PlaybackOwner } from './ownership';

export const QUEUE_FILE = 'queue.json';
export const POSITION_FILE = 'position.json';
export const ACTIVE_PLAY_FILE = 'active-play.json';

/** The server play the phone took over from (sent with "Resume on server"). */
export interface TakeoverMark {
  readonly endedAtUtc: string;
  readonly positionMs: number;
  /** radio_history id of that play; the server closes it only while it is still the open row. */
  readonly historyId: number | null;
}

export interface PersistedPlayer {
  readonly owner: PlaybackOwner;
  /** Generation the native items were queued under (reconciled on restore). */
  readonly generation: number;
  readonly queue: LocalQueue;
  readonly context: PlayContext | null;
  readonly takeover: TakeoverMark | null;
  /** Server the queue's track ids belong to (null: none known when it was built). */
  readonly serverId: string | null;
}

export interface PersistedPosition {
  readonly trackId: number;
  readonly index: number;
  readonly positionMs: number;
  readonly savedAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null; // half-written or corrupt: treated as absent
  }
};

export const serializePlayer = (p: PersistedPlayer): string => JSON.stringify({
  version: 1, owner: p.owner, generation: p.generation, queue: toPersisted(p.queue), tracks: p.queue.tracks,
  context: p.context, takeover: p.takeover, serverId: p.serverId,
});

const parseTakeover = (raw: unknown): TakeoverMark | null =>
  isRecord(raw) && typeof raw.endedAtUtc === 'string' && Number.isInteger(raw.positionMs)
    ? { endedAtUtc: raw.endedAtUtc, positionMs: raw.positionMs as number, historyId: Number.isInteger(raw.historyId) ? (raw.historyId as number) : null }
    : null;

const isTrack = (v: unknown): v is Track => isRecord(v) && Number.isInteger(v.id) && typeof v.title === 'string';

export const parsePlayer = (text: string | null): PersistedPlayer | null => {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.tracks)) return null;
  const byId = new Map(raw.tracks.filter(isTrack).map((t) => [t.id, t]));
  const queue = fromPersisted(raw.queue, (id) => byId.get(id));
  if (!queue) return null;
  const owner: PlaybackOwner = raw.owner === 'local' ? 'local' : 'server';
  const context = isRecord(raw.context) ? (raw.context as unknown as PlayContext) : null;
  const generation = Number.isInteger(raw.generation) ? (raw.generation as number) : 0;
  const serverId = typeof raw.serverId === 'string' ? raw.serverId : null;
  return { owner, generation, queue, context, takeover: parseTakeover(raw.takeover), serverId };
};

export const serializePosition = (p: PersistedPosition): string => JSON.stringify({ version: 1, ...p });

export const parsePosition = (text: string | null): PersistedPosition | null => {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.version !== 1) return null;
  const { trackId, index, positionMs, savedAt } = raw;
  const ints = [trackId, index].every((v) => Number.isInteger(v));
  const nums = [positionMs, savedAt].every((v) => typeof v === 'number' && Number.isFinite(v));
  if (!ints || !nums) return null;
  return { trackId: trackId as number, index: index as number, positionMs: positionMs as number, savedAt: savedAt as number };
};

/** Apply the position checkpoint when it still names the same queue slot. */
export const restorePosition = (queue: LocalQueue, pos: PersistedPosition | null): { queue: LocalQueue; positionMs: number } => {
  if (!pos || queue.tracks[pos.index]?.id !== pos.trackId) return { queue, positionMs: 0 };
  return { queue: { ...queue, index: pos.index }, positionMs: Math.max(0, pos.positionMs) };
};

export interface PlayCheckpoint {
  /** Native media id the active play belongs to. */
  readonly itemId: string | null;
  readonly active: ActivePlay | null;
  /** Completed plays not yet appended to the outbox. */
  readonly completed: readonly PlayRecord[];
}

export const EMPTY_CHECKPOINT: PlayCheckpoint = { itemId: null, active: null, completed: [] };

export const serializeCheckpoint = (c: PlayCheckpoint): string => JSON.stringify({ version: 2, ...c });

const ACTIVE_KEYS = ['id', 'trackId', 'sourceType', 'startedAt', 'status', 'listenedMs', 'accruedUntil', 'positionMs'];
const RECORD_KEYS = ['id', 'trackId', 'startedAtUtc', 'endedAtUtc', 'listenedMs', 'endReason', 'sourceType'];
const END_REASONS: ReadonlySet<unknown> = new Set<EndReason>(['completed', 'skip', 'prev', 'new_play', 'stop', 'error', 'interrupted']);

const hasKeys = (raw: unknown, keys: readonly string[]): raw is Record<string, unknown> =>
  isRecord(raw) && keys.every((k) => k in raw);

/**
 * v1 files (before the monotonic clock) used the wall clock for accruedUntil;
 * files before elapsedMs fall back to the wall span (lastSeenAt - startedAt).
 */
const parseActive = (raw: unknown): ActivePlay | null => {
  if (!hasKeys(raw, ACTIVE_KEYS)) return null;
  const lastSeenAt = (typeof raw.lastSeenAt === 'number' ? raw.lastSeenAt : raw.accruedUntil) as number;
  const serverId = typeof raw.serverId === 'string' ? raw.serverId : null;
  const playlistId = Number.isInteger(raw.playlistId) ? raw.playlistId : null;
  const elapsedMs = typeof raw.elapsedMs === 'number' ? raw.elapsedMs : Math.max(0, lastSeenAt - (raw.startedAt as number));
  return { ...(raw as unknown as ActivePlay), lastSeenAt, elapsedMs, serverId, playlistId: playlistId as number | null };
};

const parseRecord = (raw: unknown): PlayRecord | null => {
  if (!hasKeys(raw, RECORD_KEYS) || typeof raw.id !== 'string' || !END_REASONS.has(raw.endReason)) return null;
  const serverId = typeof raw.serverId === 'string' ? raw.serverId : null;
  const playlistId = Number.isInteger(raw.playlistId) ? (raw.playlistId as number) : null;
  return { ...(raw as unknown as PlayRecord), serverId, playlistId };
};

/** v2 checkpoint, or a v1 active-play file (no item id: it is closed on restore). */
export const parseCheckpoint = (text: string | null): PlayCheckpoint => {
  const raw = parseJson(text);
  if (!isRecord(raw)) return EMPTY_CHECKPOINT;
  if (raw.version !== 2) return { ...EMPTY_CHECKPOINT, active: parseActive(raw) };
  const completed = Array.isArray(raw.completed) ? raw.completed.map(parseRecord).filter((r): r is PlayRecord => r !== null) : [];
  const itemId = typeof raw.itemId === 'string' ? raw.itemId : null;
  return { itemId, active: parseActive(raw.active), completed };
};
