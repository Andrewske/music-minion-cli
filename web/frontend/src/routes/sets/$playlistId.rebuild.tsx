import { createFileRoute } from '@tanstack/react-router';
import { SetRebuild } from '../../pages/SetRebuild';

export const Route = createFileRoute('/sets/$playlistId/rebuild')({
  component: SetRebuildRoute,
});

function SetRebuildRoute(): JSX.Element {
  const { playlistId } = Route.useParams();
  const numericId = parseInt(playlistId, 10);
  if (isNaN(numericId)) {
    return <div className="min-h-screen bg-black flex items-center justify-center text-white/60 text-sm">Invalid set ID</div>;
  }
  // key: a different set gets fresh audio elements and filters
  return <SetRebuild key={numericId} playlistId={numericId} />;
}
