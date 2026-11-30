/**
 * Local player persistence (Decision 3): the queue file is rewritten on
 * every queue/owner change, the position file every 5 s while playing (and
 * on pause, seek and transitions), the active-play file at each recorder
 * checkpoint. Tracks are stored with the queue so a restore never needs the
 * network or a prepared snapshot.
 */
import type { PlayContext, Track } from '@music-minion/shared';
import { fromPersisted, toPersisted } from '../offline/local-queue/localQueue';
import type { LocalQueue } from '../offline/local-queue/localQueue';
import type { ActivePlay } from '../offline/play-recorder/playRecorder';
import type { PlaybackOwner } from './ownership';

export const QUEUE_FILE = 'queue.json';
export const POSITION_FILE = 'position.json';
export const ACTIVE_PLAY_FILE = 'active-play.json';

export interface PersistedPlayer {
  readonly owner: PlaybackOwner;
  readonly queue: LocalQueue;
  readonly context: PlayContext | null;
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

export const serializePlayer = (p: PersistedPlayer): string =>
  JSON.stringify({ version: 1, owner: p.owner, queue: toPersisted(p.queue), tracks: p.queue.tracks, context: p.context });

const isTrack = (v: unknown): v is Track => isRecord(v) && Number.isInteger(v.id) && typeof v.title === 'string';

export const parsePlayer = (text: string | null): PersistedPlayer | null => {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.tracks)) return null;
  const byId = new Map(raw.tracks.filter(isTrack).map((t) => [t.id, t]));
  const queue = fromPersisted(raw.queue, (id) => byId.get(id));
  if (!queue) return null;
  const owner: PlaybackOwner = raw.owner === 'local' ? 'local' : 'server';
  const context = isRecord(raw.context) ? (raw.context as unknown as PlayContext) : null;
  return { owner, queue, context };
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

const ACTIVE_KEYS = ['id', 'trackId', 'sourceType', 'startedAt', 'status', 'listenedMs', 'accruedUntil', 'positionMs'];

export const parseActivePlay = (text: string | null): ActivePlay | null => {
  const raw = parseJson(text);
  if (!isRecord(raw) || !ACTIVE_KEYS.every((k) => k in raw)) return null;
  return raw as unknown as ActivePlay;
};
