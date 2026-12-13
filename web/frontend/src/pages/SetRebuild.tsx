import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { CandidateFilters, SetDetail } from '../api/sets';
import { CandidatePanel } from '../components/sets/CandidatePanel';
import { RecordingBar } from '../components/sets/RecordingBar';
import { SetTracklist } from '../components/sets/SetTracklist';
import { EmojiDisplay } from '../components/EmojiDisplay';
import { useSetAudio } from '../hooks/useSetAudio';
import { useSetCandidates, useSetRebuild } from '../hooks/useSetRebuild';
import { useSetShortcuts } from '../hooks/useSetShortcuts';
import { DEFAULT_BPM_BAND, SKIP_MS, resumePositionMs } from '../lib/setRebuild';

const SEARCH_DEBOUNCE_MS = 250;
const EMPTY_FILTERS: CandidateFilters = { q: '', bpm: null, band: DEFAULT_BPM_BAND, genres: [] };

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

interface SetRebuildViewProps {
  playlistId: number;
  detail: SetDetail;
  rebuild: ReturnType<typeof useSetRebuild>;
}

/** Mounted once the set has loaded, so the audio hook always has a recording. */
function SetRebuildView({ playlistId, detail, rebuild }: SetRebuildViewProps): JSX.Element {
  const { set, entries } = detail;
  const { recordingRef, previewRef, ...audio } = useSetAudio(
    set.recording_track_id, (set.recording_duration ?? 0) * 1000, resumePositionMs(entries),
  );
  const [filters, setFilters] = useState<CandidateFilters>(EMPTY_FILTERS);
  const { candidates, isFetching } = useSetCandidates(playlistId, useDebounced(filters, SEARCH_DEBOUNCE_MS));
  const searchRef = useRef<HTMLInputElement | null>(null);
  const nowMs = audio.currentRecordingMs;
  const durationMs = audio.recordingDurationMs;

  const handleAdd = async (trackId: number): Promise<void> => {
    const result = await rebuild.add({ trackId, positionMs: nowMs() });
    if (!result.comment_written) toast.warning("Added, but this file format can't carry the set code in its comment");
    if (audio.previewId === trackId) audio.back();
  };

  useSetShortcuts({
    toggle: audio.toggleRecording,
    back: audio.back,
    skip: (direction) => audio.skip(direction * SKIP_MS),
    focusSearch: () => searchRef.current?.focus(),
  });

  return (
    <div className="min-h-screen bg-black font-inter p-6">
      <audio ref={recordingRef} preload="metadata" />
      <audio ref={previewRef} preload="none" />
      <div className="max-w-6xl mx-auto flex flex-col gap-4">
        <header className="flex items-center gap-3">
          {set.emoji_id && <EmojiDisplay emojiId={set.emoji_id} size="md" />}
          <div>
            <h1 className="text-lg font-medium text-white/90">{set.set_code} · {set.name}</h1>
            <p className="text-xs text-white/40">Rebuild tracklist · recorded {set.recorded_on ?? 'date unknown'}</p>
          </div>
        </header>
        <RecordingBar title={set.recording_title ?? 'Recording'} ms={audio.recordingMs} durationMs={durationMs}
          playing={audio.recordingPlaying} markers={entries.flatMap((e) => (e.position_ms === null ? [] : [e.position_ms]))}
          onToggle={audio.toggleRecording} onSeek={audio.seekRecording} onSkip={audio.skip} />
        <div className="grid grid-cols-1 lg:grid-cols-[3fr_2fr] gap-4 items-start">
          <CandidatePanel recordedOn={set.recorded_on} filters={filters} onFiltersChange={setFilters}
            candidates={candidates} isFetching={isFetching} recordingMs={audio.recordingMs}
            previewId={audio.previewId} previewPlaying={audio.previewPlaying} searchRef={searchRef} busy={rebuild.isSaving}
            onPreview={audio.preview} onTogglePreview={audio.togglePreview} onBack={audio.back}
            onAdd={(trackId) => void handleAdd(trackId).catch(() => undefined)} />
          <SetTracklist entries={entries} recordingMs={audio.recordingMs} busy={rebuild.isSaving} onSeek={audio.seekRecording}
            onRetime={(trackId) => rebuild.retime({ trackId, positionMs: nowMs() })} onRemove={rebuild.remove} />
        </div>
      </div>
    </div>
  );
}

/** Rebuild a DJ set's tracklist by listening to its recording (#127). */
export function SetRebuild({ playlistId }: { playlistId: number }): JSX.Element {
  const rebuild = useSetRebuild(playlistId);
  if (rebuild.isLoading) {
    return <div className="min-h-screen bg-black flex items-center justify-center text-white/40 text-sm font-sf-mono">Loading...</div>;
  }
  if (!rebuild.detail) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center text-white/60 text-sm">
        {rebuild.error?.message ?? 'Set not found'}
      </div>
    );
  }
  return <SetRebuildView playlistId={playlistId} detail={rebuild.detail} rebuild={rebuild} />;
}
