/**
 * Prepared organizer sessions (offline plan Phase 4a): a session fetched with
 * the read-only GET /buckets/sessions/{id}, plus title/artist/relpath per
 * track id from /tracks/lookup, stamped with fetchedAt and the server_id it
 * came from. Pure types, file names and parsers; I/O lives in refreshSessions.
 */
import type { Bucket, BucketSession, BucketSessionStatus, TrackName } from '@music-minion/shared';
import type { SnapshotTrack } from '../snapshots/snapshots';

export const SESSION_SNAPSHOT_SCHEMA_VERSION = 1;
export const ORGANIZER_INDEX_FILE = 'organizer-index.json';
/** /tracks/lookup accepts up to 5000 ids; smaller chunks keep each request quick. */
export const LOOKUP_CHUNK_SIZE = 500;

export interface PreparedSession {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly playlistId: number;
  readonly playlistName: string;
  readonly serverId: string;
  readonly fetchedAt: number;
  readonly session: BucketSession;
  /** Keyed by track id (string keys: JSON objects). */
  readonly tracks: Readonly<Record<string, SnapshotTrack>>;
}

/** Small per-session summary kept in the index file (drives the Prepare screen). */
export interface SessionMeta {
  readonly sessionId: string;
  readonly playlistId: number;
  readonly playlistName: string;
  readonly name: string | null;
  readonly status: BucketSessionStatus;
  readonly serverId: string;
  readonly fetchedAt: number;
  readonly relpaths: readonly (string | null)[];
}

export interface OrganizerIndex {
  readonly schemaVersion: number;
  /** null until the first refresh picks the default (most recently opened active session). */
  readonly selection: readonly string[] | null;
  readonly meta: Readonly<Record<string, SessionMeta>>;
}

export const EMPTY_ORGANIZER_INDEX: OrganizerIndex = { schemaVersion: SESSION_SNAPSHOT_SCHEMA_VERSION, selection: null, meta: {} };

/** Server ids are uuid4 hex; anything else would be unsafe in a file name. */
export const isSafeSessionId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);

export const sessionFile = (id: string): string => {
  if (!isSafeSessionId(id)) throw new Error(`sessionFile: unsafe session id ${JSON.stringify(id)}`);
  return `organizer-session-${id}.json`;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isIdList = (v: unknown): v is number[] => Array.isArray(v) && v.every((x) => Number.isInteger(x));
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isNumberOrNull = (v: unknown): v is number | null => v === null || typeof v === 'number';
const STATUSES: readonly string[] = ['active', 'parked', 'applied', 'discarded'];

const isBucket = (v: unknown): v is Bucket =>
  isRecord(v) && typeof v.id === 'string' && typeof v.name === 'string' && isIdList(v.track_ids) &&
  isStringOrNull(v.emoji_id ?? null) && isNumberOrNull(v.linked_playlist_id ?? null);

const toBucket = (b: Bucket): Bucket => ({
  id: b.id,
  name: b.name,
  emoji_id: b.emoji_id ?? null,
  position: typeof b.position === 'number' ? b.position : 0,
  track_ids: [...b.track_ids],
  linked_playlist_id: b.linked_playlist_id ?? null,
  linked_playlist_name: b.linked_playlist_name ?? null,
  linked_playlist_soundcloud_id: b.linked_playlist_soundcloud_id ?? null,
});

/** Session payload (wire or stored) -> BucketSession, or null when the shape is off. */
export const parseSession = (raw: unknown): BucketSession | null => {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !Number.isInteger(raw.playlist_id)) return null;
  if (!STATUSES.includes(String(raw.status)) || !isIdList(raw.unassigned_track_ids)) return null;
  if (!Array.isArray(raw.buckets) || !raw.buckets.every(isBucket)) return null;
  return {
    id: raw.id,
    playlist_id: Number(raw.playlist_id),
    status: raw.status as BucketSessionStatus,
    name: typeof raw.name === 'string' ? raw.name : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    buckets: raw.buckets.map(toBucket),
    unassigned_track_ids: [...raw.unassigned_track_ids],
  };
};

const isSnapshotTrack = (v: unknown): v is SnapshotTrack =>
  isRecord(v) && Number.isInteger(v.id) && typeof v.title === 'string' && isStringOrNull(v.libraryRelpath ?? null);

const parseTracks = (raw: unknown): Record<string, SnapshotTrack> | null => {
  if (!isRecord(raw)) return null;
  const entries = Object.entries(raw);
  return entries.every(([, t]) => isSnapshotTrack(t)) ? Object.fromEntries(entries) as Record<string, SnapshotTrack> : null;
};

/** Stored file -> PreparedSession; null for another schema, another session, or a bad shape. */
export const parsePreparedSession = (raw: unknown, sessionId: string): PreparedSession | null => {
  if (!isRecord(raw) || raw.schemaVersion !== SESSION_SNAPSHOT_SCHEMA_VERSION || raw.sessionId !== sessionId) return null;
  const session = parseSession(raw.session);
  const tracks = parseTracks(raw.tracks);
  if (!session || session.id !== sessionId || !tracks) return null;
  if (typeof raw.serverId !== 'string' || typeof raw.fetchedAt !== 'number') return null;
  return {
    schemaVersion: SESSION_SNAPSHOT_SCHEMA_VERSION,
    sessionId,
    playlistId: session.playlist_id,
    playlistName: typeof raw.playlistName === 'string' ? raw.playlistName : `Playlist ${session.playlist_id}`,
    serverId: raw.serverId,
    fetchedAt: raw.fetchedAt,
    session,
    tracks,
  };
};

export const parseOrganizerIndex = (raw: unknown): OrganizerIndex => {
  if (!isRecord(raw) || raw.schemaVersion !== SESSION_SNAPSHOT_SCHEMA_VERSION || !isRecord(raw.meta)) return EMPTY_ORGANIZER_INDEX;
  const selection = Array.isArray(raw.selection) ? raw.selection.filter((x): x is string => typeof x === 'string') : null;
  return { schemaVersion: SESSION_SNAPSHOT_SCHEMA_VERSION, selection, meta: raw.meta as OrganizerIndex['meta'] };
};

/** Every track id the session shows (unassigned + all buckets), sorted and unique. */
export const sessionTrackIdSet = (session: BucketSession): number[] => {
  const ids = new Set<number>(session.unassigned_track_ids);
  session.buckets.forEach((b) => b.track_ids.forEach((id) => ids.add(id)));
  return [...ids].sort((a, b) => a - b);
};

export const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export const trackFromLookup = (t: TrackName): SnapshotTrack => ({
  id: t.id,
  title: t.title ?? `Track #${t.id}`,
  artist: t.artist ?? null,
  ...(t.duration != null ? { duration: t.duration } : {}),
  libraryRelpath: t.library_relpath ?? null,
});

export const tracksById = (tracks: readonly SnapshotTrack[]): Record<string, SnapshotTrack> =>
  Object.fromEntries(tracks.map((t) => [String(t.id), t]));

export const sessionMetaOf = (p: PreparedSession): SessionMeta => ({
  sessionId: p.sessionId,
  playlistId: p.playlistId,
  playlistName: p.playlistName,
  name: p.session.name,
  status: p.session.status,
  serverId: p.serverId,
  fetchedAt: p.fetchedAt,
  relpaths: Object.values(p.tracks).map((t) => t.libraryRelpath),
});

export const withSessionMeta = (index: OrganizerIndex, meta: SessionMeta): OrganizerIndex => ({
  ...index,
  meta: { ...index.meta, [meta.sessionId]: meta },
});

export const toggleSessionSelection = (selection: readonly string[], id: string): string[] =>
  selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id];

/** Keep meta only for selected sessions; returns the ids whose files should go. */
export const pruneUnselectedSessions = (index: OrganizerIndex): { index: OrganizerIndex; removed: string[] } => {
  const keep = new Set(index.selection ?? []);
  const removed = Object.keys(index.meta).filter((id) => !keep.has(id));
  const meta = Object.fromEntries(Object.entries(index.meta).filter(([id]) => keep.has(id)));
  return { index: { ...index, meta }, removed };
};

/** Linked buckets push to playlists (and SoundCloud): online only for now. */
export const isLinkedBucket = (bucket: Bucket): boolean => bucket.linked_playlist_id !== null;
