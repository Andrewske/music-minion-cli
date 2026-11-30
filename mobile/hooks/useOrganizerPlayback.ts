/**
 * Organizer playback: play the session's unassigned pool (server organizer
 * loop online, local player over on-device files offline), and keep a local
 * organizer queue in step with the projection as tracks get assigned.
 */
import { useCallback, useEffect, useMemo } from 'react';
import type { BucketSession, Track } from '@music-minion/shared';
import { unassignedPool } from '../features/offline/organizer/organizerPlayback';
import type { SnapshotTrack } from '../features/offline/snapshots/snapshots';
import { useLocalLibraryStore } from '../stores/localLibraryStore';
import { followOrganizerPool, playOrganizerPool } from '../stores/localPlayer';

export interface OrganizerPlayback {
  /** Unassigned tracks with a file on the phone. */
  readonly onDeviceCount: number;
  /** Something to play right now (offline: on-device tracks only). */
  readonly canPlay: boolean;
  readonly play: (startTrackId: number | null) => Promise<boolean>;
}

function useOnDevicePool(session: BucketSession | undefined, tracks: Readonly<Record<string, SnapshotTrack>>): Track[] {
  const lookup = useLocalLibraryStore((s) => s.lookup);
  const index = useLocalLibraryStore((s) => s.index);
  return useMemo(
    // No index yet: nothing is on the device. A re-index re-filters.
    () => (session ? unassignedPool(session, tracks, (relpath) => index !== null && lookup(relpath) !== null) : []),
    [session, tracks, lookup, index]
  );
}

export function useOrganizerPlayback(
  session: BucketSession | undefined,
  tracks: Readonly<Record<string, SnapshotTrack>>,
  reachable: boolean
): OrganizerPlayback {
  const onDevice = useOnDevicePool(session, tracks);
  const sessionId = session?.id;
  // Idempotent: an unchanged pool leaves the queue as it is.
  useEffect(() => {
    if (sessionId) followOrganizerPool(sessionId, onDevice);
  }, [sessionId, onDevice]);

  const play = useCallback(
    (startTrackId: number | null): Promise<boolean> => {
      if (!session) return Promise.resolve(false);
      const pool = reachable ? unassignedPool(session, tracks, null) : onDevice;
      return playOrganizerPool({ sessionId: session.id, playlistId: session.playlist_id, pool, startTrackId });
    },
    [session, tracks, reachable, onDevice]
  );
  const canPlay = reachable ? (session?.unassigned_track_ids.length ?? 0) > 0 : onDevice.length > 0;
  return { onDeviceCount: onDevice.length, canPlay, play };
}
