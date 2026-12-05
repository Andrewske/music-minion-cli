import { useState, useEffect, useCallback } from 'react';
import { usePlaylistBuilder } from '../hooks/usePlaylistBuilder';
import { useIPCWebSocket } from '../hooks/useIPCWebSocket';
import { usePlayerStore, seekToFraction } from '../stores/playerStore';
import { builderApi } from '../api/builder';
import type { Track } from '../api/builder';
import { TrackQueueTable } from '../components/builder/TrackQueueTable';
import { TrackDisplay } from '../components/builder/TrackDisplay';
import { WaveformSection } from '../components/builder/WaveformSection';
import { BuilderActions } from '../components/builder/BuilderActions';
import FilterPanel from '../components/builder/FilterPanel';
import { SkippedTracksDialog } from '../components/builder/SkippedTracksDialog';
import { SortExportButton } from '../components/SortExportButton';

interface PlaylistBuilderProps {
  playlistId: number;
  playlistName: string;
  playlistType: 'manual' | 'smart';
  soundcloudPlaylistId?: string;
}

export function PlaylistBuilder({ playlistId, playlistName, playlistType, soundcloudPlaylistId }: PlaylistBuilderProps) {
  const [queueTrackId, setQueueTrackId] = useState<number | null>(null);
  const [loopEnabled, setLoopEnabled] = useState(true);
  const [isSkippedDialogOpen, setIsSkippedDialogOpen] = useState(false);
  const [isSyncingToSoundCloud, setIsSyncingToSoundCloud] = useState(false);
  const [syncMessage, setSyncMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [localTrackOverrides, setLocalTrackOverrides] = useState<Record<number, { emojis?: string[] }>>({});

  // Global player state
  const { currentTrack: globalCurrentTrack, isPlaying, play, pause, resume } = usePlayerStore();

  // Unified hook for both playlist types
  const builder = usePlaylistBuilder(playlistId, playlistType);

  // Merge local overrides with tracks for display
  const getTrackWithOverrides = (track: Track): Track => ({
    ...track,
    ...localTrackOverrides[track.id],
  });

  const handleTrackEmojiUpdate = (updatedTrack: { id: number; emojis?: string[] }): void => {
    setLocalTrackOverrides(prev => ({
      ...prev,
      [updatedTrack.id]: { emojis: updatedTrack.emojis },
    }));
  };

  // Derive queue index from ID; null or not found (filtered out) means first track
  const foundIndex = queueTrackId === null
    ? 0
    : builder.tracks.findIndex(t => t.id === queueTrackId);
  const queueIndex = foundIndex === -1 ? 0 : foundIndex;

  // Reset queue to first track when sorting changes (adjusted during render)
  const [prevSorting, setPrevSorting] = useState(builder.sorting);
  if (builder.sorting !== prevSorting) {
    setPrevSorting(builder.sorting);
    setQueueTrackId(null);
  }

  // Current track for display: prefer global player track if it matches this builder's context,
  // otherwise fall back to the local queue position
  const localCurrentTrack = builder.tracks[queueIndex] ?? null;
  const currentTrack = globalCurrentTrack ?? localCurrentTrack;

  // Activate builder mode on mount, deactivate on unmount
  useEffect(() => {
    if (playlistId) {
      builderApi.activateBuilderMode(playlistId);

      return () => {
        builderApi.deactivateBuilderMode();
      };
    }
  }, [playlistId]);

  // Handle keyboard shortcuts via WebSocket (useRef pattern)
  useIPCWebSocket({
    onBuilderAdd: () => {
      if (playlistType === 'manual' && currentTrack && !builder.isAddingTrack && !builder.isSkippingTrack) {
        handleAdd();
      }
    },
    onBuilderSkip: () => {
      if (currentTrack && !builder.isAddingTrack && !builder.isSkippingTrack) {
        handleSkip();
      }
    }
  });

  // Auto-play when queue track changes (initial load or queue advancement)
  useEffect(() => {
    if (localCurrentTrack && !globalCurrentTrack) {
      play(localCurrentTrack, { type: 'builder', playlist_id: playlistId });
    }
  }, [localCurrentTrack, globalCurrentTrack, play, playlistId]);

  // Handle play/pause toggle via global player
  const handleTogglePlayPause = useCallback((): void => {
    if (isPlaying) {
      pause();
    } else {
      resume();
    }
  }, [isPlaying, pause, resume]);

  // Keyboard shortcuts for waveform control
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key >= '0' && e.key <= '9') {
        seekToFraction(parseInt(e.key) / 10);
      }
      if (e.key === ' ') {
        e.preventDefault();
        handleTogglePlayPause();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleTogglePlayPause]);

  // Handle add track (manual playlists only)
  const handleAdd = async (): Promise<void> => {
    const trackToAdd = currentTrack;
    if (!trackToAdd || builder.isAddingTrack || builder.isSkippingTrack) return;

    await builder.addTrack.mutateAsync(trackToAdd.id);

    // Advance queue to next track by ID and play it
    const nextIndex = queueIndex + 1;
    if (nextIndex < builder.tracks.length) {
      const nextTrack = builder.tracks[nextIndex];
      setQueueTrackId(nextTrack.id);
      play(nextTrack, { type: 'builder', playlist_id: playlistId });
    }
  };

  // Handle skip track (both playlist types)
  const handleSkip = async (): Promise<void> => {
    const trackToSkip = currentTrack;
    if (!trackToSkip || builder.isAddingTrack || builder.isSkippingTrack) return;

    await builder.skipTrack.mutateAsync(trackToSkip.id);

    // Advance queue to next track by ID and play it
    const nextIndex = queueIndex + 1;
    if (nextIndex < builder.tracks.length) {
      const nextTrack = builder.tracks[nextIndex];
      setQueueTrackId(nextTrack.id);
      play(nextTrack, { type: 'builder', playlist_id: playlistId });
    }
  };

  // Handle waveform finish (loop or skip)
  const handleWaveformFinish = (): void => {
    if (loopEnabled) {
      // For looping in builder, pause then resume to restart
      pause();
      setTimeout(() => resume(), 100);
    } else {
      handleSkip();
    }
  };

  // Handle sync to SoundCloud
  const handleSyncToSoundCloud = async (): Promise<void> => {
    if (isSyncingToSoundCloud || !soundcloudPlaylistId) return;

    setIsSyncingToSoundCloud(true);
    setSyncMessage(null);

    try {
      const response = await fetch(`/api/playlists/${playlistId}/sync-to-soundcloud`, {
        method: 'POST',
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ detail: 'Unknown error' }));
        throw new Error(errorData.detail || `HTTP ${response.status}`);
      }

      const data = await response.json();
      setSyncMessage({
        type: 'success',
        text: `Synced ${data.synced_count} tracks to SoundCloud`,
      });

      // Clear success message after 5 seconds
      setTimeout(() => setSyncMessage(null), 5000);
    } catch (error) {
      setSyncMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to sync',
      });
    } finally {
      setIsSyncingToSoundCloud(false);
    }
  };

  // Loading state
  if (builder.isLoading) {
    return (
      <div className="min-h-screen bg-black font-inter flex items-center justify-center">
        <div className="text-white/40 text-sm">Loading...</div>
      </div>
    );
  }

  // Main content (track display, waveform, actions)
  const renderMainContent = () => (
    <>
      {currentTrack && queueIndex < builder.tracks.length ? (
        <div className="space-y-6 md:space-y-12">
          {/* Player section - sticky on mobile */}
          <div className="sticky top-10 md:static z-10 bg-black pb-4 md:pb-0">
            {/* Track Display */}
            <TrackDisplay
              track={getTrackWithOverrides(currentTrack)}
              onEmojiUpdate={handleTrackEmojiUpdate}
            />

            {/* Waveform */}
            <WaveformSection
              track={currentTrack}
              isPlaying={isPlaying}
              loopEnabled={loopEnabled}
              onTogglePlayPause={handleTogglePlayPause}
              onLoopChange={setLoopEnabled}
              onFinish={handleWaveformFinish}
            />

            {/* Actions */}
            <BuilderActions
              playlistType={playlistType}
              onAdd={playlistType === 'manual' ? handleAdd : undefined}
              onSkip={handleSkip}
              isAddingTrack={builder.isAddingTrack}
              isSkippingTrack={builder.isSkippingTrack}
            />
          </div>

          {/* Track Queue */}
          <TrackQueueTable
            tracks={builder.tracks}
            queueIndex={queueIndex >= 0 ? queueIndex : 0}
            nowPlayingId={globalCurrentTrack?.id ?? null}
            onTrackClick={(track) => {
              play(track, { type: 'builder', playlist_id: playlistId });
            }}
            sorting={builder.sorting}
            onSortingChange={builder.setSorting}
            onLoadMore={() => builder.fetchNextPage()}
            hasMore={builder.hasNextPage ?? false}
            isLoadingMore={builder.isFetchingNextPage}
          />
        </div>
      ) : (
        <div className="py-20 text-center">
          <p className="text-white/40 text-sm">
            {queueIndex >= builder.tracks.length ? 'No more tracks' : 'Loading...'}
          </p>
        </div>
      )}
    </>
  );

  return (
    <div className="min-h-screen bg-black font-inter text-white">
      <div className="max-w-6xl mx-auto px-4 md:px-8 py-4 md:py-8">
        {/* Header with playlist name and track count */}
        <div className="flex justify-between items-center mb-6">
          <div>
            <p className="text-white/40 text-sm font-sf-mono mb-1">
              {playlistType === 'smart' ? '[Smart]' : '[Manual]'}
            </p>
            <h1 className="text-xl text-white/60">{playlistName}</h1>
          </div>
          <div className="flex items-center gap-4">
            <span className="text-white/40 text-sm">{builder.tracks.length} tracks</span>
            {soundcloudPlaylistId && (
              <button
                onClick={handleSyncToSoundCloud}
                disabled={isSyncingToSoundCloud}
                className="px-4 py-2 text-orange-400 hover:text-orange-300 disabled:text-orange-400/50
                  text-sm transition-colors border border-orange-400/30 hover:border-orange-400/50
                  disabled:border-orange-400/20 rounded"
              >
                {isSyncingToSoundCloud ? 'Syncing...' : 'Sync to SoundCloud'}
              </button>
            )}
            {playlistType === 'manual' && (
              <SortExportButton
                playlistId={playlistId}
                className="flex items-center gap-2 px-4 py-2 text-white/60 hover:text-white/90 disabled:text-white/30
                  text-sm transition-colors border border-white/20 hover:border-white/40 rounded"
              />
            )}
            <button
              onClick={() => setIsSkippedDialogOpen(true)}
              className="px-4 py-2 text-white/40 hover:text-white/60 text-sm transition-colors"
            >
              Skipped ({builder.skippedTracks?.length ?? 0})
            </button>
          </div>
          {syncMessage && (
            <div className={`mt-2 text-sm ${syncMessage.type === 'success' ? 'text-green-400' : 'text-red-400'}`}>
              {syncMessage.text}
            </div>
          )}
        </div>

        {playlistType === 'smart' ? (
          // Smart playlist: two-column layout with sidebar
          <div className="flex gap-8">
            {/* Sidebar */}
            <aside className="w-64 shrink-0">
              <div className="bg-black/50 border border-obsidian-border rounded-lg p-4">
                <FilterPanel
                  filters={builder.filters}
                  onUpdate={(newFilters) => builder.updateFilters.mutate(newFilters)}
                  isUpdating={builder.updateFilters.isPending}
                  playlistId={playlistId}
                />
              </div>
            </aside>
            {/* Main content */}
            <main className="flex-1">
              {renderMainContent()}
            </main>
          </div>
        ) : (
          // Manual playlist: full width
          <main>
            {renderMainContent()}
          </main>
        )}
      </div>

      {/* Skipped Tracks Dialog (both playlist types) */}
      <SkippedTracksDialog
        open={isSkippedDialogOpen}
        onClose={() => setIsSkippedDialogOpen(false)}
        tracks={builder.skippedTracks ?? []}
        onUnskip={(trackId) => builder.unskipTrack.mutate(trackId)}
        isUnskipping={builder.unskipTrack.isPending}
      />
    </div>
  );
}
