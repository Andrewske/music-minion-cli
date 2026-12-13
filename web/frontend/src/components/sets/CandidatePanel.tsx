import { Pause, Play, Plus, Undo2 } from 'lucide-react';
import { useEffect, type RefObject } from 'react';
import type { CandidateFilters, SetCandidate } from '../../api/sets';
import { cutoffLabel, folderLabel, formatMs } from '../../lib/setRebuild';
import { useGenreStore } from '../../stores/genreStore';

interface CandidatePanelProps {
  recordedOn: string | null;
  filters: CandidateFilters;
  onFiltersChange: (filters: CandidateFilters) => void;
  candidates: SetCandidate[];
  isFetching: boolean;
  recordingMs: number;
  previewId: number | null;
  previewPlaying: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  /** A set write is in flight; adds wait so they land in order. */
  busy: boolean;
  onPreview: (trackId: number) => void;
  onTogglePreview: () => void;
  onBack: () => void;
  onAdd: (trackId: number) => void;
}

const inputClass = 'bg-white/5 border border-white/10 rounded px-2 py-1.5 text-sm text-white/90 placeholder:text-white/30 focus:outline-none focus:border-obsidian-accent/60';

function FilterBar({ filters, onFiltersChange, searchRef }: Pick<CandidatePanelProps, 'filters' | 'onFiltersChange' | 'searchRef'>): JSX.Element {
  const { genres, fetchGenres } = useGenreStore();
  useEffect(() => {
    if (genres.length === 0) void fetchGenres();
  }, [genres.length, fetchGenres]);
  const genre = filters.genres[0] ?? '';
  return (
    <div className="flex flex-wrap gap-2">
      <input ref={searchRef} className={`${inputClass} flex-1 min-w-[12rem]`} placeholder="Search artist / title (/)"
        value={filters.q} onChange={(e) => onFiltersChange({ ...filters, q: e.target.value })} />
      <input className={`${inputClass} w-24`} type="number" min={1} placeholder="BPM" value={filters.bpm ?? ''}
        onChange={(e) => onFiltersChange({ ...filters, bpm: e.target.value ? Number(e.target.value) : null })} />
      <select className={`${inputClass} w-20`} value={filters.band} title="BPM band (mix pitch)"
        onChange={(e) => onFiltersChange({ ...filters, band: Number(e.target.value) })}>
        {[3, 6, 10].map((band) => <option key={band} value={band}>±{band}%</option>)}
      </select>
      <select className={`${inputClass} w-40`} value={genre}
        onChange={(e) => onFiltersChange({ ...filters, genres: e.target.value ? [e.target.value] : [] })}>
        <option value="">Any genre</option>
        {genres.map((g) => <option key={g.id} value={g.name}>{g.name}</option>)}
      </select>
    </div>
  );
}

interface RowProps {
  candidate: SetCandidate;
  isPreviewing: boolean;
  previewPlaying: boolean;
  recordingMs: number;
  busy: boolean;
  onPreview: (trackId: number) => void;
  onTogglePreview: () => void;
  onAdd: (trackId: number) => void;
}

function CandidateRow({ candidate, isPreviewing, previewPlaying, recordingMs, busy, onPreview, onTogglePreview, onAdd }: RowProps): JSX.Element {
  const playing = isPreviewing && previewPlaying;
  return (
    <li className={`flex items-center gap-2 px-2 py-1.5 rounded ${isPreviewing ? 'bg-obsidian-accent/10' : 'hover:bg-white/5'}`}>
      <button type="button" onClick={() => (isPreviewing ? onTogglePreview() : onPreview(candidate.id))}
        className="p-1 text-white/60 hover:text-obsidian-accent" title="Preview (pauses the recording)">
        {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
      </button>
      <span className="min-w-0 flex-1 truncate text-sm text-white/80">
        {candidate.artist ?? 'Unknown'} – {candidate.title ?? 'Untitled'}
      </span>
      <span className="text-xs text-white/40 font-sf-mono w-10 text-right">{candidate.bpm ? Math.round(candidate.bpm) : '–'}</span>
      <span className="text-xs text-white/40 w-24 truncate">{candidate.genre ?? ''}</span>
      <span className="text-xs text-white/40 w-16 text-right">{folderLabel(candidate.folder_month)}</span>
      <button type="button" onClick={() => onAdd(candidate.id)} disabled={busy}
        className="flex items-center gap-1 px-2 py-1 text-xs border border-obsidian-accent/50 text-obsidian-accent rounded hover:bg-obsidian-accent hover:text-black transition-colors disabled:opacity-40 disabled:pointer-events-none"
        title="Add to the set at the recording's current time">
        <Plus className="w-3 h-3" /> {formatMs(recordingMs)}
      </button>
    </li>
  );
}

/** Filterable library candidates with preview (pause and swap) and add-at-time. */
export function CandidatePanel(props: CandidatePanelProps): JSX.Element {
  const { recordedOn, candidates, isFetching, previewId, onBack } = props;
  return (
    <section className="border border-white/10 rounded-lg p-3 flex flex-col gap-3 min-h-0">
      <FilterBar filters={props.filters} onFiltersChange={props.onFiltersChange} searchRef={props.searchRef} />
      <div className="flex items-center justify-between text-xs text-white/40">
        <span>{candidates.length} candidates · {cutoffLabel(recordedOn)}{isFetching ? ' · …' : ''}</span>
        {previewId !== null && (
          <button type="button" onClick={onBack} className="flex items-center gap-1 text-obsidian-accent hover:underline">
            <Undo2 className="w-3.5 h-3.5" /> Back to recording (Esc)
          </button>
        )}
      </div>
      <ul className="space-y-0.5 overflow-y-auto max-h-[60vh]">
        {candidates.map((candidate) => (
          <CandidateRow key={candidate.id} candidate={candidate} isPreviewing={candidate.id === previewId}
            previewPlaying={props.previewPlaying} recordingMs={props.recordingMs} busy={props.busy}
            onPreview={props.onPreview} onTogglePreview={props.onTogglePreview} onAdd={props.onAdd} />
        ))}
      </ul>
    </section>
  );
}
