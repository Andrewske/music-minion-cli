import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownWideNarrow } from 'lucide-react';
import { rankAndExportPlaylist } from '../api/playlists';
import type { RankAndExportResult } from '../api/playlists';

type Status =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done'; result: RankAndExportResult }
  | { kind: 'error'; message: string };

function summarize(status: Status): { text: string; title?: string; tone: string } | null {
  if (status.kind === 'done') {
    const { crate, phone } = status.result;
    const skipped = phone.skipped.length ? `, ${phone.skipped.length} skipped` : '';
    return {
      text: `Sorted · ${crate.tracks} → Serato · ${phone.tracks} → phone${skipped}`,
      title: [crate.path, phone.path, ...phone.skipped].join('\n'),
      tone: 'text-green-400',
    };
  }
  if (status.kind === 'error') return { text: status.message, tone: 'text-red-400' };
  return null;
}

interface SortExportButtonProps {
  playlistId: number;
  className: string;
}

/** Sorts a playlist best-first by comparison ELO, then writes its Serato crate + PowerAmp M3U8. */
export function SortExportButton({ playlistId, className }: SortExportButtonProps): JSX.Element {
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const queryClient = useQueryClient();

  const run = async (): Promise<void> => {
    setStatus({ kind: 'busy' });
    try {
      const result = await rankAndExportPlaylist(playlistId);
      setStatus({ kind: 'done', result });
      void queryClient.invalidateQueries({ queryKey: ['builder-tracks', playlistId] });
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Sort + export failed' });
    }
  };

  const summary = summarize(status);
  return (
    <span className="flex items-center gap-2 min-w-0">
      <button
        type="button"
        className={className}
        onClick={run}
        disabled={status.kind === 'busy'}
        title="Sort by rating (best first), then export a Serato crate and a PowerAmp playlist"
      >
        <ArrowDownWideNarrow className="w-3.5 h-3.5" />
        {status.kind === 'busy' ? 'Exporting…' : 'Sort + export'}
      </button>
      {summary && (
        <span className={`text-xs truncate ${summary.tone}`} title={summary.title}>
          {summary.text}
        </span>
      )}
    </span>
  );
}
