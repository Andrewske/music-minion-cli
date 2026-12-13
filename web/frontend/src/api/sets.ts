/**
 * DJ-set tracklist rebuild API (#127). Desktop-only, so it lives in web, not shared.
 */
import { apiRequest } from './client';

export interface SetInfo {
  id: number;
  name: string;
  set_code: string;
  recorded_on: string | null;
  emoji_id: string | null;
  soundcloud_url: string | null;
  recording_track_id: number;
  recording_title: string | null;
  recording_duration: number | null;
}

export interface SetEntry {
  track_id: number;
  position: number;
  position_ms: number | null;
  title: string | null;
  artist: string | null;
  bpm: number | null;
  genre: string | null;
  duration: number | null;
  comment_supported: boolean;
}

export interface SetDetail {
  set: SetInfo;
  entries: SetEntry[];
}

export interface SetAddResult extends SetDetail {
  inserted: boolean;
  comment_written: boolean;
}

export interface SetCandidate {
  id: number;
  title: string | null;
  artist: string | null;
  genre: string | null;
  bpm: number | null;
  year: number | null;
  duration: number | null;
  folder_month: string | null;
}

export interface CandidateFilters {
  q: string;
  bpm: number | null;
  band: number;
  genres: string[];
}

export function getSetDetail(playlistId: number): Promise<SetDetail> {
  return apiRequest<SetDetail>(`/sets/${playlistId}`);
}

export function getSetCandidates(playlistId: number, filters: CandidateFilters): Promise<SetCandidate[]> {
  const params = new URLSearchParams({ q: filters.q, band: String(filters.band) });
  if (filters.bpm) params.set('bpm', String(filters.bpm));
  filters.genres.forEach((genre) => params.append('genre', genre));
  return apiRequest<SetCandidate[]>(`/sets/${playlistId}/candidates?${params.toString()}`);
}

export function addSetTrack(playlistId: number, trackId: number, positionMs: number | null): Promise<SetAddResult> {
  return apiRequest<SetAddResult>(`/sets/${playlistId}/tracks`, {
    method: 'POST',
    body: JSON.stringify({ track_id: trackId, position_ms: positionMs }),
  });
}

export function retimeSetTrack(playlistId: number, trackId: number, positionMs: number | null): Promise<SetDetail> {
  return apiRequest<SetDetail>(`/sets/${playlistId}/tracks/${trackId}`, {
    method: 'PATCH',
    body: JSON.stringify({ position_ms: positionMs }),
  });
}

export function removeSetTrack(playlistId: number, trackId: number): Promise<SetDetail> {
  return apiRequest<SetDetail>(`/sets/${playlistId}/tracks/${trackId}`, { method: 'DELETE' });
}
