import type { Playlist, PlaylistStatsResponse, PlaylistTracksResponse } from '../types/index';
import type { Filter, Track } from './builder';
import { getDefaultApiClient } from './client';

/** `library` defaults to the backend's active library. */
export async function createPlaylist(name: string, description: string = '', library?: string): Promise<Playlist> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description, library }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    try {
      const error = JSON.parse(errorText);
      throw new Error(error.detail || 'Failed to create playlist');
    } catch {
      throw new Error(`Failed to create playlist: ${response.status} ${errorText.substring(0, 100)}`);
    }
  }

  return response.json();
}

export async function getPlaylistStats(playlistId: number): Promise<PlaylistStatsResponse> {
  return getDefaultApiClient().request<PlaylistStatsResponse>(`/playlists/${playlistId}/stats`);
}

export async function getPlaylistTracks(
  playlistId: number,
  options?: { limit?: number }
): Promise<PlaylistTracksResponse> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  const query = params.toString();
  return getDefaultApiClient().request<PlaylistTracksResponse>(
    `/playlists/${playlistId}/tracks${query ? `?${query}` : ''}`
  );
}

export async function getSmartFilters(playlistId: number): Promise<Filter[]> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/filters`);
  if (!response.ok) throw new Error('Failed to fetch filters');
  const data = await response.json();
  return data.filters;
}

export async function updateSmartFilters(
  playlistId: number,
  filters: Filter[]
): Promise<Filter[]> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/filters`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(filters),
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to update filters');
  }
  const data = await response.json();
  return data.filters;
}

export async function pinPlaylist(playlistId: number): Promise<{ playlist: Playlist }> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/pin`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to pin playlist');
  return response.json();
}

export async function unpinPlaylist(playlistId: number): Promise<{ playlist: Playlist }> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/pin`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Failed to unpin playlist');
  return response.json();
}

export async function reorderPinnedPlaylist(
  playlistId: number,
  position: number
): Promise<{ playlist: Playlist }> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/pin`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ position }),
  });
  if (!response.ok) throw new Error('Failed to reorder playlist');
  return response.json();
}

export async function deletePlaylist(
  playlistId: number
): Promise<{ deleted: boolean; playlist_id: number }> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Failed to delete playlist');
  return response.json();
}

export async function skipSmartPlaylistTrack(
  playlistId: number,
  trackId: number
): Promise<void> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/skip/${trackId}`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to skip track');
}

export async function unskipSmartPlaylistTrack(
  playlistId: number,
  trackId: number
): Promise<void> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/skip/${trackId}`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Failed to unskip track');
}

export async function getSmartPlaylistSkippedTracks(
  playlistId: number
): Promise<Track[]> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/skipped`);
  if (!response.ok) throw new Error('Failed to fetch skipped tracks');
  const data = await response.json();
  return data.skipped;
}

export async function getSmartPlaylistTracks(
  playlistId: number,
  limit: number = 100,
  offset: number = 0,
  sortField: string = 'artist',
  sortDirection: string = 'asc'
): Promise<{ tracks: Track[]; total: number; hasMore: boolean }> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    sort_field: sortField,
    sort_direction: sortDirection,
  });
  const response = await fetch(`${baseUrl}/playlists/${playlistId}/tracks?${params}`);
  if (!response.ok) throw new Error('Failed to fetch tracks');
  return response.json();
}

/** Every playlist across libraries (local, soundcloud, ...). */
export async function getAllPlaylists(): Promise<Playlist[]> {
  const data = await getDefaultApiClient().request<{ playlists: Playlist[] }>('/playlists');
  return data.playlists;
}

export async function getPlaylistsByLibrary(library: string): Promise<Playlist[]> {
  const baseUrl = getDefaultApiClient().getBaseUrl();
  const params = new URLSearchParams({ library });
  const response = await fetch(`${baseUrl}/playlists?${params}`);
  if (!response.ok) throw new Error('Failed to fetch playlists');
  const data = await response.json();
  return data.playlists;
}

export interface TrackPlaylistRef {
  id: number;
  name: string;
}

/** Manual playlists that contain the track. */
export async function getTrackPlaylists(trackId: number): Promise<TrackPlaylistRef[]> {
  return getDefaultApiClient().request<TrackPlaylistRef[]>(`/tracks/${trackId}/playlists`);
}

export async function addTrackToPlaylist(playlistId: number, trackId: number): Promise<void> {
  await getDefaultApiClient().request(`/playlists/${playlistId}/tracks/${trackId}`, { method: 'POST' });
}

export async function removeTrackFromPlaylist(playlistId: number, trackId: number): Promise<void> {
  await getDefaultApiClient().request(`/playlists/${playlistId}/tracks/${trackId}`, { method: 'DELETE' });
}

export interface RankAndExportResult {
  playlist_id: number;
  crate: { path: string; tracks: number };
  phone: { path: string; tracks: number; skipped: string[] };
}

/** Sort a local manual playlist by comparison ELO, then write its Serato crate + PowerAmp M3U8. */
export async function rankAndExportPlaylist(playlistId: number): Promise<RankAndExportResult> {
  return getDefaultApiClient().post<RankAndExportResult>(`/playlists/${playlistId}/rank-and-export`);
}

export interface ShareExportResult {
  playlist_id: number;
  folder: string;
  playlists: { name: string; path: string; tracks: number }[];
  copied: number;
  missing: string[];
  orphans: string[];
  skipped: string[];
}

export interface ShareTargets {
  playlist_ids: number[];
  label: string;
}

/** Playlist ids configured for sharing (config.toml [share]), plus the button label. */
export async function getShareTargets(): Promise<ShareTargets> {
  return getDefaultApiClient().request<ShareTargets>('/playlists/share-targets');
}

/** Copy new audio into the shared folder and rewrite the playlist + its bucket-linked playlists as M3U8s. */
export async function shareExportPlaylist(playlistId: number): Promise<ShareExportResult> {
  return getDefaultApiClient().post<ShareExportResult>(`/playlists/${playlistId}/share-export`);
}
