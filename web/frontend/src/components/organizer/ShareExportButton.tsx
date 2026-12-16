import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Share2 } from 'lucide-react';
import { getShareTargets, shareExportPlaylist } from '../../api/playlists';
import type { ShareExportResult } from '../../api/playlists';

type Status =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done'; result: ShareExportResult }
  | { kind: 'error'; message: string };

export function summarizeShare(result: ShareExportResult): { text: string; title: string; tone: string } {
  const problems = result.missing.length + result.skipped.length;
  const parts = [`${result.copied} new`, `${result.playlists.length} playlists`];
  if (result.missing.length) parts.push(`${result.missing.length} missing`);
  return {
    text: `Shared · ${parts.join(' · ')}`,
    title: [
      result.folder,
      ...result.playlists.map((p) => `${p.name}: ${p.tracks}`),
      ...result.skipped,
      ...result.missing.map((m) => `missing: ${m}`),
      ...(result.orphans.length ? [`${result.orphans.length} files no longer in any playlist`] : []),
    ].join('\n'),
    tone: problems ? 'text-yellow-400' : 'text-green-400',
  };
}

interface ShareExportButtonProps {
  playlistId: number;
}

/** Shown only for playlists listed under [share] in config.toml. */
export function ShareExportButton({ playlistId }: ShareExportButtonProps): JSX.Element | null {
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const { data: targets } = useQuery({ queryKey: ['share-targets'], queryFn: getShareTargets, staleTime: Infinity });

  if (!targets?.playlist_ids.includes(playlistId)) return null;

  const run = async (): Promise<void> => {
    setStatus({ kind: 'busy' });
    try {
      setStatus({ kind: 'done', result: await shareExportPlaylist(playlistId) });
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Share failed' });
    }
  };

  const summary =
    status.kind === 'done'
      ? summarizeShare(status.result)
      : status.kind === 'error'
        ? { text: status.message, title: status.message, tone: 'text-red-400' }
        : null;
  return (
    <span className="flex items-center gap-2 min-w-0">
      {summary && (
        <span className={`text-xs truncate max-w-56 ${summary.tone}`} title={summary.title}>
          {summary.text}
        </span>
      )}
      <button
        type="button"
        onClick={run}
        disabled={status.kind === 'busy'}
        className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-white/60 hover:text-pink-300 border border-white/10 rounded disabled:opacity-40 transition-colors"
        title="Copy new tracks into the shared folder and rewrite this playlist and its bucket playlists"
      >
        <Share2 className="w-3.5 h-3.5" />
        {status.kind === 'busy' ? 'Sharing…' : targets.label}
      </button>
    </span>
  );
}
