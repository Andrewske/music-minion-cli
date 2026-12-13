import { AlertTriangle, Clock, X } from 'lucide-react';
import type { SetEntry } from '../../api/sets';
import { formatMs } from '../../lib/setRebuild';

interface SetTracklistProps {
  entries: SetEntry[];
  recordingMs: number;
  busy: boolean;
  onSeek: (ms: number) => void;
  onRetime: (trackId: number) => void;
  onRemove: (trackId: number) => void;
}

function EntryRow({ entry, busy, onSeek, onRetime, onRemove }: Omit<SetTracklistProps, 'entries' | 'recordingMs'> & { entry: SetEntry }): JSX.Element {
  const time = entry.position_ms;
  return (
    <li className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-white/5 group">
      <button type="button" disabled={time === null} onClick={() => time !== null && onSeek(time)}
        className="font-sf-mono text-xs text-obsidian-accent w-14 text-left disabled:text-white/30" title="Jump to this point in the recording">
        {formatMs(time)}
      </button>
      <span className="min-w-0 flex-1 truncate text-sm text-white/80">
        {entry.artist ?? 'Unknown'} – {entry.title ?? 'Untitled'}
      </span>
      {!entry.comment_supported && (
        <span title="This file format can't carry the set code in its comment">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400/80" />
        </span>
      )}
      <button type="button" onClick={() => onRetime(entry.track_id)} disabled={busy} title="Set time to the recording's current position"
        className="opacity-0 group-hover:opacity-100 p-1 text-white/50 hover:text-white">
        <Clock className="w-3.5 h-3.5" />
      </button>
      <button type="button" onClick={() => onRemove(entry.track_id)} disabled={busy} title="Remove from set (strips the comment code and emoji)"
        className="opacity-0 group-hover:opacity-100 p-1 text-white/50 hover:text-red-400">
        <X className="w-3.5 h-3.5" />
      </button>
    </li>
  );
}

/** The tracklist so far, in recording order. */
export function SetTracklist({ entries, recordingMs, busy, onSeek, onRetime, onRemove }: SetTracklistProps): JSX.Element {
  return (
    <section className="border border-white/10 rounded-lg p-3">
      <h2 className="text-xs uppercase tracking-wider text-white/40 mb-2">
        Tracklist · {entries.length} · now {formatMs(recordingMs)}
      </h2>
      {entries.length === 0 ? (
        <p className="text-sm text-white/40 px-2 py-4">Nothing yet. Pause on a track, find it on the left, and add it.</p>
      ) : (
        <ol className="space-y-0.5">
          {entries.map((entry) => (
            <EntryRow key={entry.track_id} entry={entry} busy={busy} onSeek={onSeek} onRetime={onRetime} onRemove={onRemove} />
          ))}
        </ol>
      )}
    </section>
  );
}
