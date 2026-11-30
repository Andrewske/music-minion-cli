/**
 * Read endpoints bound to one client (built from a `ServerTarget`'s base
 * URL), instead of the shared module functions that follow the mutable
 * default client. Same paths and shapes as @music-minion/shared.
 */
import type { ActiveSessionSummary, ApiClient, BucketSession, TrackName } from '@music-minion/shared';
import type { PlaylistSummary } from '../snapshots/snapshots';
import type { TracksPage } from '../snapshots/refresh';

export interface SnapshotReads {
  readonly listPlaylists: () => Promise<readonly PlaylistSummary[]>;
  readonly fetchTracksPage: (playlistId: number, offset: number, limit: number) => Promise<TracksPage>;
  readonly fetchComparisonSnapshot: (playlistId: number) => Promise<unknown>;
}

export interface SessionReads {
  readonly listActiveSessions: () => Promise<readonly ActiveSessionSummary[]>;
  readonly fetchSession: (sessionId: string) => Promise<unknown>;
  readonly lookupTracks: (ids: readonly number[]) => Promise<readonly TrackName[]>;
}

export interface LiveSessionCalls {
  readonly getSession: (sessionId: string) => Promise<BucketSession>;
  readonly createOrResume: (playlistId: number) => Promise<BucketSession>;
}

export const snapshotReads = (client: ApiClient): SnapshotReads => ({
  listPlaylists: async () => (await client.request<{ playlists: PlaylistSummary[] }>('/playlists?library=local')).playlists,
  fetchTracksPage: (id, offset, limit) => client.request<TracksPage>(`/playlists/${id}/tracks?limit=${limit}&offset=${offset}`),
  fetchComparisonSnapshot: (id) => client.request<unknown>(`/comparisons/offline-snapshot?playlist_id=${id}`),
});

export const sessionReads = (client: ApiClient): SessionReads => ({
  listActiveSessions: () => client.request<ActiveSessionSummary[]>('/buckets/sessions/active'),
  fetchSession: (id) => client.request<unknown>(`/buckets/sessions/${encodeURIComponent(id)}`),
  lookupTracks: async (ids) => (ids.length === 0 ? [] : client.post<TrackName[]>('/tracks/lookup', { ids })),
});

export const liveSessionCalls = (client: ApiClient): LiveSessionCalls => ({
  getSession: (id) => client.request<BucketSession>(`/buckets/sessions/${encodeURIComponent(id)}`),
  createOrResume: (playlistId) => client.post<BucketSession>('/buckets/sessions', { playlist_id: playlistId }),
});
