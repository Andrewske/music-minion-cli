-- Hermetic E2E seed for the combined offline build. Apply to a SCRATCH copy of
-- ~/backups/music-minion/laptop-20261021-200948.db after the backend has migrated it
-- (track ids are from that snapshot). See docs/offline-mobile-plan.md, "E2E results".
BEGIN;
-- Comparisons: manual playlist, all 5 tracks on the device. id 3 sorts first
-- in the offline picker (snapshot index keys iterate ascending).
INSERT INTO playlists (id, name, type, library, track_count, pin_order, updated_at)
  VALUES (3, 'E2E Compare', 'manual', 'local', 5, 0, '2026-11-01 00:00:00');
INSERT INTO playlist_tracks (playlist_id, track_id, position)
  VALUES (3,2,0),(3,5527,1),(3,23821,2),(3,25634,3),(3,35474,4);
-- Default offline selection = "2026" + pinned: keep it to 2026 + E2E Compare.
UPDATE playlists SET pin_order = NULL WHERE id IN (26, 381);
-- Organizer: newest activity (first in the Recent-sorted picker), 8 tracks,
-- one active session with two unlinked buckets and nothing assigned.
INSERT INTO playlists (id, name, type, library, track_count, updated_at)
  VALUES (5, 'E2E Organizer', 'manual', 'local', 8, '2026-12-31 00:00:00');
INSERT INTO playlist_tracks (playlist_id, track_id, position)
  VALUES (5,2,0),(5,5527,1),(5,23821,2),(5,25634,3),(5,35474,4),(5,34956,5),(5,35247,6),(5,35248,7);
INSERT INTO bucket_sessions (id, playlist_id, status, name, last_opened_at)
  VALUES ('e2e0000000000000000000000000sess', 5, 'active', NULL, '2026-12-31 00:00:00');
INSERT INTO buckets (id, session_id, name, position)
  VALUES ('e2e00000000000000000000000bucket1', 'e2e0000000000000000000000000sess', 'Keep', 0),
         ('e2e00000000000000000000000bucket2', 'e2e0000000000000000000000000sess', 'Maybe', 1);
COMMIT;
