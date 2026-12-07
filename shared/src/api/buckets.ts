import { getDefaultApiClient } from './client';

// Types
export type BucketSessionStatus = 'active' | 'parked' | 'applied' | 'discarded';

export interface BucketSession {
  id: string;
  playlist_id: number;
  status: BucketSessionStatus;
  name: string | null;
  created_at: string;
  buckets: Bucket[];
  unassigned_track_ids: number[];
}

/** Lightweight row for the session switcher list (non-discarded, newest-opened first). */
export interface SessionSummary {
  id: string;
  playlist_id: number;
  name: string | null;
  status: BucketSessionStatus;
  created_at: string;
  last_opened_at: string | null;
  bucket_count: number;
  assigned_count: number;
}

export interface Bucket {
  id: string;
  name: string;
  emoji_id: string | null;
  position: number;
  track_ids: number[];
  linked_playlist_id: number | null;
  linked_playlist_name: string | null;
  linked_playlist_soundcloud_id: string | null;
}

export interface CreateSessionBody {
  playlist_id: number;
}

export interface CreateBucketBody {
  name: string;
  emoji_id?: string;
}

export interface UpdateBucketBody {
  name?: string;
  emoji_id?: string | null;
}

export interface MoveBucketBody {
  direction: 'up' | 'down';
}

export interface ReorderTracksBody {
  track_ids: number[];
}

export interface LinkBucketBody {
  playlist_id: number | null;
}

/** Result of linking: tracks in the linked playlist that are unassigned in this session. */
export interface LinkBucketResult {
  linked: boolean;
  pullable_track_ids: number[];
}

export interface PullLinkedTracksResponse {
  assigned: number;
}

export interface BucketLinkResponse {
  playlist_id: number | null;
}

export interface SyncSoundCloudResponse {
  pulled: number;
  pushed_adds: number;
  pushed_removals: number;
  errors: string[];
}

// Helper to get buckets base URL
const bucketsBase = (): string => `${getDefaultApiClient().getBaseUrl()}/buckets`;

// Session operations

export async function createOrResumeSession(playlistId: number): Promise<BucketSession> {
  const response = await fetch(`${bucketsBase()}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playlist_id: playlistId }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    try {
      const error = JSON.parse(errorText);
      throw new Error(error.detail || 'Failed to create/resume session');
    } catch {
      throw new Error(`Failed to create/resume session: ${response.status} ${errorText.substring(0, 100)}`);
    }
  }

  return response.json();
}

export async function listSessions(playlistId: number): Promise<SessionSummary[]> {
  const response = await fetch(`${bucketsBase()}/sessions?playlist_id=${playlistId}`);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to list sessions');
  }
  return response.json();
}

export async function createNewSession(playlistId: number, name: string | null = null): Promise<BucketSession> {
  const response = await fetch(`${bucketsBase()}/sessions/new`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playlist_id: playlistId, name }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to create session');
  }
  return response.json();
}

export async function activateSession(sessionId: string): Promise<BucketSession> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}/activate`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to activate session');
  }
  return response.json();
}

export async function renameSession(sessionId: string, name: string | null): Promise<void> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to rename session');
  }
}

/** Every playlist's active session (read-only; mobile Prepare offline). */
export interface ActiveSessionSummary {
  id: string;
  playlist_id: number;
  playlist_name: string;
  name: string | null;
  last_opened_at: string | null;
  bucket_count: number;
  assigned_count: number;
}

export async function listActiveSessions(): Promise<ActiveSessionSummary[]> {
  return getDefaultApiClient().request<ActiveSessionSummary[]>('/buckets/sessions/active');
}

export async function getSession(sessionId: string): Promise<BucketSession> {
  return getDefaultApiClient().request<BucketSession>(`/buckets/sessions/${sessionId}`);
}

export async function discardSession(sessionId: string): Promise<void> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}`, { method: 'DELETE' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to discard session');
  }
}

export async function applySession(sessionId: string): Promise<void> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}/apply`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to apply session');
  }
}

export async function finalizeSession(sessionId: string): Promise<void> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}/finalize`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to finalize session');
  }
}

// Bucket operations

export async function createBucket(sessionId: string, body: CreateBucketBody): Promise<Bucket> {
  const response = await fetch(`${bucketsBase()}/sessions/${sessionId}/buckets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to create bucket');
  }

  return response.json();
}

export async function updateBucket(bucketId: string, body: UpdateBucketBody): Promise<Bucket> {
  const response = await fetch(`${bucketsBase()}/${bucketId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to update bucket');
  }

  return response.json();
}

export async function deleteBucket(bucketId: string): Promise<void> {
  const response = await fetch(`${bucketsBase()}/${bucketId}`, { method: 'DELETE' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to delete bucket');
  }
}

export async function moveBucket(bucketId: string, direction: 'up' | 'down'): Promise<void> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ direction }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to move bucket');
  }
}

export async function shuffleBucket(bucketId: string): Promise<number[]> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/shuffle`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to shuffle bucket');
  }
  const data = await response.json();
  return data.track_ids;
}

// Bulk rating ("Apply rating": bucket order -> playlist ELO)

export interface BucketRatingRow {
  track_id: number;
  before: number;
  after: number;
}

export interface BucketRatingPreview {
  track_ids: number[];
  /** 'redistribute' re-deals the bucket's ratings; 'band' spreads an unrated bucket. */
  method: 'redistribute' | 'band';
  rows: BucketRatingRow[];
}

export interface BucketRatingApplied extends BucketRatingPreview {
  /** null: the order already matched, nothing was written. */
  application_id: string | null;
}

/** True when applying would change no rating (unrated tracks preview as 1500). */
export function isNoopRating(preview: BucketRatingPreview): boolean {
  return preview.rows.every((r) => Math.abs(r.after - r.before) < 1e-6);
}

export interface BucketRatingUndone {
  restored: number;
  skipped: number;
}

/** Error carrying the HTTP status, so callers can react to 409 (stale / not newest). */
export type BucketRatingError = Error & { status: number };

async function ratingRequest<T>(path: string, init: RequestInit, action: string): Promise<T> {
  const response = await fetch(`${bucketsBase()}${path}`, init);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw Object.assign(new Error(error.detail || `Failed to ${action}`), { status: response.status });
  }
  return response.json();
}

export function previewBucketRating(bucketId: string): Promise<BucketRatingPreview> {
  return ratingRequest(`/${bucketId}/rating/preview`, {}, 'preview rating');
}

export function applyBucketRating(bucketId: string, trackIds: number[]): Promise<BucketRatingApplied> {
  return ratingRequest(
    `/${bucketId}/rating/apply`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_ids: trackIds }),
    },
    'apply rating'
  );
}

export function undoBucketRating(applicationId: string): Promise<BucketRatingUndone> {
  return ratingRequest(`/rating-applications/${applicationId}/undo`, { method: 'POST' }, 'undo rating');
}

// Track assignment

export async function assignTrack(bucketId: string, trackId: number): Promise<void> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/tracks/${trackId}`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to assign track');
  }
}

export async function unassignTrack(bucketId: string, trackId: number): Promise<void> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/tracks/${trackId}`, { method: 'DELETE' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to unassign track');
  }
}

export async function reorderTracks(bucketId: string, trackIds: number[]): Promise<void> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/tracks/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track_ids: trackIds }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to reorder tracks');
  }
}

// Bucket linking

export async function linkBucket(bucketId: string, playlistId: number | null): Promise<LinkBucketResult> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playlist_id: playlistId }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to link bucket');
  }
  return response.json();
}

export async function pullLinkedTracks(bucketId: string): Promise<PullLinkedTracksResponse> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/pull-linked`, { method: 'POST' });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to pull linked tracks');
  }
  return response.json();
}

export async function getBucketLink(bucketId: string): Promise<BucketLinkResponse> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/link`);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(error.detail || 'Failed to get bucket link');
  }
  return response.json();
}

export async function syncBucketSoundCloud(bucketId: string): Promise<SyncSoundCloudResponse> {
  const response = await fetch(`${bucketsBase()}/${bucketId}/sync-soundcloud`, {
    method: 'POST',
  });
  if (!response.ok) {
    const errorText = await response.text();
    try {
      const error = JSON.parse(errorText);
      throw new Error(error.detail || 'Sync failed');
    } catch {
      throw new Error(errorText || 'Sync failed');
    }
  }
  return response.json();
}
