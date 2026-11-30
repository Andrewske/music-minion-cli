/**
 * Organizer playback pool: the projected session's unassigned tracks as
 * player tracks. Offline, only tracks with a file on the phone qualify.
 */
import type { BucketSession, Track, TrackName } from '@music-minion/shared';
import { snapshotTrackToTrack } from '../../local-player/dataLayerAdapters';
import type { SnapshotTrack } from '../snapshots/snapshots';
import { trackFromLookup } from './sessionSnapshot';

/** null = no filter (server playback streams anything). */
export type OnDeviceFilter = ((relpath: string | null) => boolean) | null;

const toTrack = (id: number, meta: SnapshotTrack | undefined): Track =>
  meta ? snapshotTrackToTrack(meta) : { id, title: `Track #${id}` };

export const unassignedPool = (
  session: BucketSession,
  tracks: Readonly<Record<string, SnapshotTrack>>,
  onDevice: OnDeviceFilter,
): Track[] =>
  session.unassigned_track_ids
    .filter((id) => onDevice === null || onDevice(tracks[String(id)]?.libraryRelpath ?? null))
    .map((id) => toTrack(id, tracks[String(id)]));

/** Prepared metadata overlaid with fresher /tracks/lookup rows (online). */
export const mergeTrackMeta = (
  prepared: Readonly<Record<string, SnapshotTrack>>,
  lookup: readonly TrackName[] | undefined,
): Record<string, SnapshotTrack> => ({
  ...prepared,
  ...Object.fromEntries((lookup ?? []).map((t) => [String(t.id), trackFromLookup(t)])),
});
