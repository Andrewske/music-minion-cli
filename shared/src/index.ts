// API client
export { createApiClient, setDefaultApiClient, getDefaultApiClient, ApiError } from './api/client';
export type { ApiClient } from './api/client';

// Types
export type {
  TrackInfo, Playlist, ComparisonPair, ComparisonProgress,
  ComparisonRequest, RecordComparisonRequest, UndoComparisonRequest, ComparisonResponse,
  WaveformData, GenreStat, FoldersResponse,
  PlaylistBasicStats, PlaylistEloAnalysis, PlaylistQualityMetrics,
  ArtistStat, GenreDistribution, PlaylistTrackEntry, TrackReposter,
  PlaylistTracksResponse, PlaylistStatsResponse,
} from './types/index';
export type { DimensionPair, TrackDimensionVote } from './types/quicktag';

// API modules — re-export selectively to avoid name collisions
export { startComparison, recordComparison, undoComparison, activateComparisonMode, deactivateComparisonMode } from './api/comparisons';
export {
  createPlaylist, getPlaylistStats, getPlaylistTracks, getSmartFilters,
  updateSmartFilters, pinPlaylist, unpinPlaylist, reorderPinnedPlaylist,
  deletePlaylist, skipSmartPlaylistTrack, unskipSmartPlaylistTrack,
  getSmartPlaylistSkippedTracks, getSmartPlaylistTracks, getPlaylistsByLibrary, getAllPlaylists,
  getTrackPlaylists, addTrackToPlaylist, removeTrackFromPlaylist, rankAndExportPlaylist,
  getShareTargets, shareExportPlaylist,
} from './api/playlists';
export type { TrackPlaylistRef, RankAndExportResult, ShareExportResult, ShareTargets } from './api/playlists';
export {
  getStreamUrl, getWaveformData, checkStreamAvailable,
  refreshWaveform, purgeSoundcloudWaveforms, getFolders, lookupTracks, formatTrackLabel,
  getTrackNotes, saveTrackNotes,
} from './api/tracks';
export type { TrackName, TrackNotes } from './api/tracks';
export { fetchPlayerQueue, rebindOrganizerPlayback, insertIntoQueue, jumpToQueueIndex, setScLike } from './api/player';
export type { QueuePage, RebindOrganizerResponse, QueueInsertPosition, QueueInsertResponse, ScLikeResponse } from './api/player';
export { getHistory, getStats, getTopTracks } from './api/history';
export type { HistoryEntry, TopTrack, Stats, SourceFilter } from './api/history';
export type { TrackInfo as HistoryTrackInfo } from './api/history';
export {
  listGenres, createGenre, renameGenre, assignGenreEmoji, deleteGenre,
  getTrackGenres, updateTrackGenres,
} from './api/genres';
export type { GenreInfo, TrackGenre } from './api/genres';
export {
  getTopEmojis, getAllEmojis, getRecentEmojis, searchEmojis,
  addEmojiToTrack, removeEmojiFromTrack, updateEmojiMetadata, deleteCustomEmoji,
} from './api/emojis';
export type { EmojiInfo, TrackEmoji } from './api/emojis';
export {
  getSoundCloudPlaylists, matchPlaylist, createPlaylistFromMatches,
  searchTracks, getSoundCloudSyncStatus, syncSoundCloudLibrary,
  getMatchingCandidates, acceptCandidate, rejectCandidate, getMatchingStats,
} from './api/soundcloud';
export type {
  SoundCloudPlaylist, ScPlaylistMatch, MatchPlaylistResponse,
  CreatePlaylistRequest, CreatePlaylistResponse, TrackSearchResult,
  SyncResponse, SyncStatus,
  MatchCandidate, MatchCandidateTrack, MatchCandidateStats, GetMatchingCandidatesParams,
} from './api/soundcloud';
export { builderApi } from './api/builder';
export type { Filter, Track, TrackActionResponse } from './api/builder';
export * from './api/buckets';
export {
  getArtists, getArtist, getArtistLibraryTracks, getLocalArtistLibraryTracks,
  getArtistConnections, unfollowArtist, updateArtist, createMatchOverride,
  deleteMatchOverride, getPareto, syncFollowings, syncFeed, getFeedSyncStatus,
} from './api/artists';
export type {
  ArtistStats, ArtistDetail, ArtistLibraryTrack, FeedEvent, LibraryTrack, MatchOverride,
  PlaylistRef, PlaylistLibrary, ConnectionTrack, ConnectionRelation, ArtistConnection,
  ParetoResult, FeedSyncState, FirstLovedTrack, UnfollowResult, FollowingsSyncResult,
  GetArtistsOptions, CreateMatchOverrideBody, ArtistTier, UpdateArtistBody, UpdateArtistResult,
} from './api/artists';
export {
  triggerDiscoverySync, getDiscoverySyncStatus, getLastSync, seedArtists,
} from './api/discovery';
export type {
  DiscoverySyncJob, DiscoverySyncStatus, LastSync,
} from './api/discovery';
export {
  FEED_PAGE_SIZE, FEED_RANK_PRESETS, FEED_VERDICTS, FEED_VERDICT_LABELS,
  getFeedItemDecision, getFeedItemUploader, getFeedEventAt,
  getFeedItemBestRank, normalizeFeedItem, applyFeedDecision, mergeFeedDecisionResponse,
  isFeedSyncPending, isFeedSyncFailed, hasPendingFeedSync,
  isFeedItemHearted, getScLikeState, getFeedItemScLikeState, FEED_DECISION_MUTATION_KEY, getFeedRefetchInterval,
  getFeed, rateFeedItem, materializeFeedItems, prepareFeedQueue, applyMaterializedIds,
  FEED_QUEUE_LIMIT,
  startFeedBackfill,
  REVIEWED_PAGE_SIZE, getReviewed, saveFeedNote,
} from './api/feed';
export type {
  FeedSource, FeedSort, FeedRankPreset, FeedVerdict, FeedDecision, FeedItemStatus,
  FeedActionStatus, FeedArtist, FeedActionState, FeedItem, FeedPage, ScLikeState,
  GetFeedParams, RateFeedItemOptions, RateFeedItemResponse,
  MaterializeFeedItemResponse, PreparedFeedQueue,
  ReviewedItem, ReviewedPage, GetReviewedParams, FeedNoteResponse,
} from './api/feed';
export * from './api/feedFilters';
export * from './api/stories';
export * from './api/feedAgent';
export * from './api/insights';
export * from './api/cleanup';
export * from './api/followSuggestions';
export * from './api/unfollowSuggestions';

// Playback error policy (shared window/breaker/retry decision logic)
export {
  recordError, clearErrorWindow, isBreakerTripped, decidePlaybackError,
  initialErrorWindow, ERROR_WINDOW_MS, ERROR_THRESHOLD, PLAYBACK_BREAKER_MESSAGE,
  shouldSuppressPrunedSkip, PRUNE_SUPPRESSION_WINDOW_MS,
} from './playback/errorPolicy';
export type { ErrorWindowState, PlaybackErrorDecision } from './playback/errorPolicy';

// SoundCloud reauth detection (503 stream probe on playback error)
export {
  probeStreamForReauth, isReauthDetail,
  SOUNDCLOUD_REAUTH_DETAIL, SOUNDCLOUD_REAUTH_MESSAGE, REAUTH_PROBE_TIMEOUT_MS,
} from './playback/reauthProbe';

// Stores
export { createPlayerStore, getCurrentPosition, upcomingStart } from './stores/createPlayerStore';
export type { PlatformDeps, PlayerStore, PlayerState, PlayerActions, PlayContext, PlayOptions, Device, SyncStatePayload } from './stores/createPlayerStore';
export { createWebStorageAdapter, createMemoryStorageAdapter } from './stores/storage';
export { defaultDeviceName, deviceIdSuffix, resolveDeviceName } from './stores/deviceName';
export type { StorageAdapter } from './stores/storage';
