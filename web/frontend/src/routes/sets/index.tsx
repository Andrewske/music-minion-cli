import { createFileRoute, Link } from '@tanstack/react-router';
import { EmojiDisplay } from '../../components/EmojiDisplay';
import { usePlaylists } from '../../hooks/usePlaylists';
import { useLibraryStore } from '../../stores/libraryStore';

export const Route = createFileRoute('/sets/')({
  component: SetsIndex,
});

/** DJ-set playlists (set code + recording), each linking to its tracklist rebuild. */
function SetsIndex(): JSX.Element {
  const { activeLibrary } = useLibraryStore();
  const { data: playlists, isLoading } = usePlaylists(activeLibrary);
  const sets = (playlists ?? [])
    .filter((p) => p.set_code && p.recording_track_id)
    .sort((a, b) => (a.set_code ?? '').localeCompare(b.set_code ?? ''));

  return (
    <div className="min-h-screen bg-black font-inter p-6">
      <div className="max-w-2xl mx-auto">
        <h1 className="text-lg font-medium text-white/90 mb-1">Sets</h1>
        <p className="text-xs text-white/40 mb-6">Pick a set to rebuild its tracklist from the recording.</p>
        {isLoading && <div className="text-white/40 text-sm font-sf-mono">Loading...</div>}
        {!isLoading && sets.length === 0 && (
          <div className="text-white/40 text-sm">No playlists have a set code and recording yet.</div>
        )}
        <ul className="space-y-1">
          {sets.map((set) => (
            <li key={set.id}>
              <Link to="/sets/$playlistId/rebuild" params={{ playlistId: String(set.id) }}
                className="flex items-center gap-3 px-3 py-2 rounded hover:bg-white/5 text-white/70 hover:text-white">
                {set.emoji_id && <EmojiDisplay emojiId={set.emoji_id} size="sm" />}
                <span className="font-sf-mono text-xs text-obsidian-accent w-14">{set.set_code}</span>
                <span className="truncate text-sm flex-1">{set.name}</span>
                <span className="text-xs text-white/40">{set.track_count} tracks</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
