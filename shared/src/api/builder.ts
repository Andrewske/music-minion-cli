import { getDefaultApiClient } from './client';

export interface Filter {
  field: string;
  operator: string;
  value: string;
  conjunction: 'AND' | 'OR';
}

export interface Track {
  id: number;
  title: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  bpm?: number;
  key_signature?: string;
  duration?: number;
  /** Provider: 'local' | 'soundcloud' | 'spotify' — drives stream binding (SC = HLS). */
  source?: string;
  local_path?: string;
  /** Path relative to the music library root (Syncthing join key for on-device playback); null when not a library file. */
  library_relpath?: string | null;
  elo_rating?: number;
  emojis?: string[];
  /** In the user's SoundCloud likes (player queue tracks). */
  sc_liked?: boolean;
  /** SoundCloud track id; null/absent for local-only tracks (can't be liked on SC). */
  soundcloud_id?: string | null;
}

export interface TrackActionResponse {
  success: boolean;
}

export const builderApi = {
  activateBuilderMode: async (playlistId: number): Promise<void> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/activate/${playlistId}`, {
      method: 'POST'
    });
    if (!res.ok) throw new Error('Failed to activate builder mode');
  },

  deactivateBuilderMode: async (): Promise<void> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/activate`, {
      method: 'DELETE'
    });
    if (!res.ok) throw new Error('Failed to deactivate builder mode');
  },

  addTrack: async (playlistId: number, trackId: number): Promise<TrackActionResponse> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/add/${playlistId}/${trackId}`, {
      method: 'POST'
    });
    if (!res.ok) {
      const error = await res.json();
      throw new Error(error.detail || 'Failed to add track');
    }
    return res.json();
  },

  skipTrack: async (playlistId: number, trackId: number): Promise<TrackActionResponse> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/skip/${playlistId}/${trackId}`, {
      method: 'POST'
    });
    if (!res.ok) {
      const error = await res.json();
      throw new Error(error.detail || 'Failed to skip track');
    }
    return res.json();
  },

  getNextCandidate: async (playlistId: number, excludeTrackId?: number): Promise<Track | null> => {
    const client = getDefaultApiClient();
    const url = excludeTrackId
      ? `${client.getBaseUrl()}/builder/candidates/${playlistId}/next?exclude_track_id=${excludeTrackId}`
      : `${client.getBaseUrl()}/builder/candidates/${playlistId}/next`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Failed to get next candidate');
    return res.json();
  },

  getFilters: async (playlistId: number): Promise<Filter[]> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/filters/${playlistId}`);
    if (!res.ok) throw new Error('Failed to get filters');
    const data = await res.json();
    return data.filters;
  },

  updateFilters: async (playlistId: number, filters: Filter[]): Promise<void> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/filters/${playlistId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters })
    });
    if (!res.ok) {
      const error = await res.json();
      throw new Error(error.detail || 'Failed to update filters');
    }
  },

  clearFilters: async (playlistId: number): Promise<void> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/filters/${playlistId}`, {
      method: 'DELETE'
    });
    if (!res.ok) throw new Error('Failed to clear filters');
  },

  getCandidates: async (
    playlistId: number,
    limit: number = 100,
    offset: number = 0,
    sortField: string = 'artist',
    sortDirection: string = 'asc'
  ): Promise<{ candidates: Track[]; total: number; hasMore: boolean }> => {
    const client = getDefaultApiClient();
    const res = await fetch(
      `${client.getBaseUrl()}/builder/candidates/${playlistId}?limit=${limit}&offset=${offset}&sort_field=${sortField}&sort_direction=${sortDirection}`
    );
    if (!res.ok) throw new Error('Failed to get candidates');
    const data = await res.json();
    return {
      ...data,
      hasMore: offset + data.candidates.length < data.total,
    };
  },

  getSkippedTracks: async (playlistId: number): Promise<Track[]> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/skipped/${playlistId}`);
    if (!res.ok) throw new Error('Failed to get skipped tracks');
    const data = await res.json();
    return data.skipped;
  },

  unskipTrack: async (playlistId: number, trackId: number): Promise<void> => {
    const client = getDefaultApiClient();
    const res = await fetch(`${client.getBaseUrl()}/builder/skipped/${playlistId}/${trackId}`, {
      method: 'DELETE'
    });
    if (!res.ok) throw new Error('Failed to unskip track');
  }
};
