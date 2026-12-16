// Re-export from shared package
export {
  createPlaylist, getPlaylistStats, getPlaylistTracks, getSmartFilters,
  updateSmartFilters, pinPlaylist, unpinPlaylist, reorderPinnedPlaylist,
  deletePlaylist, skipSmartPlaylistTrack, unskipSmartPlaylistTrack,
  getSmartPlaylistSkippedTracks, getSmartPlaylistTracks, getPlaylistsByLibrary,
  getTrackPlaylists, addTrackToPlaylist, removeTrackFromPlaylist, rankAndExportPlaylist,
  getShareTargets, shareExportPlaylist,
} from '@music-minion/shared';
export type { TrackPlaylistRef, RankAndExportResult, ShareExportResult, ShareTargets } from '@music-minion/shared';
