# Offline playback and curation on the Android app

Status: draft plan v3, 2026-11-30. v1 was reviewed by GPT-6.2 Sol (high effort); its findings are folded in and listed at the end. v3 adds Kevin's answers (phone holds only `EDM/2026`; offline plays must backfill history), the RNTP 5.13 upgrade, and a per-feature offline map including comparisons. Replaces the `TODOS.md` entry "Android App: Offline audio cache".

## v3 changes at a glance

- **Phone holds only `EDM/2026`** (Kevin, 2026-11-30; Syncthing's completion figure ignores the phone's ignore filters). 600 local tracks. Coverage table below.
- **Upgrade RNTP 5.0.0 -> 5.13.0 instead of patching.** 5.13 wires `DefaultDataSource.Factory(this, httpFactory)`, so `file://` and `content://` play out of the box. It also has a native queue (`getQueue()` etc.), `registerRemoteHandlers` (5.11+, lockscreen/headset commands reach JS even from a cold background boot), preloading for near-gapless transitions, and Android Auto.
- **Offline plays backfill history** (the `radio_history` table behind the History page and the stories "listened" rules). Confirmed requirement; Phase 3.
- **The plan is a pattern, not an organizer feature.** New "Offline feature map" section lists every app feature. Comparisons move in as Phase 4c: the pair picker is ~30 lines of SQL, easy to run on the phone, and Kevin did 146 comparisons on `NYE 26 - Top Tracks` in the last 30 days (all 2026 files).

## Goal

Use the Music Minion Android app (`com.musicminion.app`, Expo + RNTP) as the main music player on the phone, with no connection to the pi. Flights first. Long term, it replaces PowerAmp.

"Full power" offline means:

- Play any track whose audio file already sits on the phone (Syncthing copy of `~/Music`).
- Browse prepared playlists, play them, shuffle, skip, up-next, lockscreen and headset controls.
- Use the playlist organizer on prepared sessions (assign, unassign, then create, rename, delete, reorder).
- Add and remove tracks from manual playlists.
- Everything done offline replays to the pi when the phone reconnects, with no lost or doubled writes.
- Offline plays land in the pi's history with their real start and end times.

## Non-goals (for this plan)

- No second copy of audio. Phases 1 to 4 play only files Syncthing already put on the phone. Downloading SoundCloud-only tracks is a separate, later track (Phase 6).
- No two-way DB sync. The pi DB stays the only source of truth (Oct 2026 DB ownership decision). The phone holds snapshots plus a durable log of commands.
- No web/PWA offline support. Chrome can't read the Syncthing folder, cached audio has range-request and eviction problems, and Android 17 already makes background Chrome audio fragile (PR #56).
- No offline SoundCloud actions (likes, follows, feed verdicts).
- No automatic "hand playback back to the server" on reconnect in v1 (see Decision 3).

## Verified findings (2026-11-30)

Checked against code, installed packages, the live pi DB (read-only) and Syncthing. Items marked (R) were confirmed or corrected by the GPT review.

### Files on the phone

- The laptop's Syncthing folder `ndh4m-twhxs` (`~/Music`) is shared with the Pixel 9 Pro (device `ZRSGVHH`). The phone's ignore patterns keep only `EDM/2026` (Kevin confirmed; the laptop's 99.99% completion figure doesn't reflect the phone's filters). Relative paths still start at the `Music` folder root, so pick that root (or `EDM/2026` with a known prefix) in the SAF picker.

### Offline coverage with only `EDM/2026` on the phone (pi DB, 2026-11-30)

| Playlist | Tracks | On phone |
|---|---|---|
| 2026 | 600 | 600 (100%) |
| Bday 26 | 348 | 348 (100%) |
| NYE 26 - Maybe / B2B / Top Tracks | 160 / 106 / 76 | 100% |
| StonedWithHeadphones | 406 | 128 (32%) |
| Still With You | 121 | 34 (28%) |
| Stoned With Headphones Vol 2 | 41 | 14 |
| BassHeadsDelight Vol 4-11, Stoned Vol 1 | 12-59 each | 0 |
| SoundCloud monthly playlists | | 0 |

Recent listening fits: of the last 300 `radio_history` plays, 276 were files in `EDM/2026`, the other 24 SoundCloud streams. Recent comparisons: 146 on `NYE 26 - Top Tracks`, 23 on `NYE 26 - Maybe` (30 days), both 100% on the phone.
- The pi does not share music with the phone. The laptop is the phone's music source.
- Layout: `EDM/<year>/<Mon YY>/<file>` plus `EDM/ALL`, `EDM/live_sets`, `EDM/kevinbigfoot`, `PioneerDJ/...`. 2026 folder: 503 mp3, 95 m4a, 4 aiff, 2 wav (3.0 GB).

### Tracks in the DB (pi, live)

- 33,111 tracks. Only 6,181 have a `local_path` (6,172 `local`, 7 `file`, 2 `youtube`). All 18,017 SoundCloud and 8,913 Spotify tracks have no file.
- `local_path` is absolute under `/home/kevin/Music/` (pi container mounts the same path). 2 outliers use lowercase `/home/kevin/music/youtube/...`. No duplicate paths. Correction (2026-11-30): the pi's `music.library_paths` is `['/home/kevin/Music/EDM']`, so `library_relpath` is `2026/Jan 26/x.mp3`. The phone lookup (PR #138) matches on folder-boundary suffixes in both directions, so picking either the phone's `Music` or `Music/EDM` folder works.
- Playlist coverage splits cleanly. Local-file playlists are 100% playable: `2026` (600), `All` (6,181), `NYE 26 *`, `Stoned With Headphones *`, `BassHeadsDelight *`, `Bday 26`, `Still With You`. SoundCloud monthly playlists (`Oct 26`, `2025a`, ...) are 0%.
- The last 214 listen sessions were all local-file tracks.
- A manual playlist named `Offline` (id 417, 1 track) already exists.
- DB: 210 playlists, 27,871 `playlist_tracks` rows, 17 bucket sessions, 254 MB.

### Native playback (RNTP)

- **Update (v3): RNTP 5.13.0 (2026-10-28) already fixes the blocker below.** Its service builds `DefaultDataSource.Factory(this, HeaderInjectingDataSourceFactory(DefaultHttpDataSource.Factory()))`, and its explicit preload path uses `DefaultDataSource` too. Caveat: when `cacheMaxSizeBytes` is set, non-live items (local files included) go through `CacheDataSource`, which would cache local bytes. Mobile sets no cache, so keep it that way or patch the routing. The upgrade replaces the patch; the notes below describe 5.0.0.
- `@rntp/player` 5.0.0 installed today (commercial license; personal use is fine). (R)
- **Blocker in 5.0.0:** `TrackPlayerPlaybackService.kt:95` builds ExoPlayer with `DefaultMediaSourceFactory(dataSourceFactory)`, where the factory is `HeaderInjectingDataSourceFactory(DefaultHttpDataSource.Factory())`, optionally wrapped in `CacheDataSource`. HTTP only: `file://` and `content://` fail. (R)
- Fix: `DefaultDataSource.Factory(context, cachedOrPlainHttpFactory)`, with `DefaultDataSource` **outside** the optional HTTP cache, so file/content reads bypass `CacheDataSource` (no second copy, no stale cached bytes after Syncthing replaces a file at the same URI). `ContentDataSource` honours byte offsets, so seeking works when the provider supports it. (R)
- The explicit `preloadUri` path (`:684`) is HTTP-only, swallows failures, and is dormant because mobile configures no cache. Leave it HTTP-only. (R)
- `TrackPlayerMediaItem` sets Cast `mediaUri` for any non-`file` scheme, so `content://` would leak into Cast metadata. Patch to exclude `content` too (harmless today, no Cast). (R)
- The app loads one item at a time (`setMediaItem` in `usePlaybackEngine.ts`). Next/prev are native commands routed to the JS store, which asks the server. JS background events only handle state and errors. Not gapless. (R)
- RNTP 5 ships `BrowseTree` (Android Auto). (R)

### File access (expo-file-system 55.0.26)

- `Directory.pickDirectoryAsync()` opens the SAF tree picker and calls `takePersistableUriPermission` (`FilePickerContract.kt:22`). No broad storage permission. (R)
- `Directory.list()` -> `listAsRecords()` returns `{isDirectory, uri}`, but calls `isDirectory()` on **every child**, which is a MIME-type query each. Budget thousands of content-resolver lookups for this library, not hundreds. (R, corrected)
- Document ids are opaque per the Android contract. AOSP's ExternalStorageProvider happens to emit `rootId:path`, so decoding the relpath from the URI is valid only for that provider. Validate provider and root before parsing. (R, corrected)
- `expo-sqlite`, `expo-media-library`, `@tanstack/react-query-persist-client` are not installed.

### Backend write paths

- Bucket and session ids are server-generated `uuid4().hex` (`queries/buckets.py:89`, `:348`). (R)
- `assign_track_to_bucket` dedups the membership row (`ON CONFLICT DO NOTHING`) but on a duplicate still runs emoji and linked-playlist handling, returns a freshly computed append position, and refreshes the live organizer queue. Assign commits before linked-playlist sync; that sync commits before enqueueing a SoundCloud push in memory. (R, corrected)
- Unassign commits the membership + emoji deletion before linked-playlist cleanup; a crash in between leaves the playlist dirty, and a retry 404s before reaching cleanup. Linked cleanup doesn't prove the bucket originally added the playlist row. (R)
- `move_bucket(direction)` swaps with a neighbour: replay moves twice. `shuffle_bucket` re-randomizes on replay. (R)
- Track reorder (`queries/buckets.py:807`) updates the supplied ids and moves hidden rows to the end. It doesn't validate a full permutation of current membership, so a stale order can silently mis-place a newly added track. (R)
- Creating a session parks the current active session (`queries/buckets.py:155`). Replaying a stale create changes which session is active. (R)
- Playlist add/remove return **409** for already-in / already-out, and also 409 for a SoundCloud failure. Playlist CRUD can call SoundCloud synchronously. (R, verified)
- `POST /tracks/{id}/scrobble` validates the id and writes nothing. (R)
- Play history (`radio_history`) is written by `start_play`/`end_play` inside `/player/play`, `/player/next` and the organizer loop. `start_play(now=...)` uses `now` **only for the 15-minute dedup check**; the INSERT stamps `datetime('now')`, and so does `end_play`. A dedup hit returns the existing row id, so a follow-up `end_play` overwrites that row's duration. The two calls commit separately. **Not usable for imports.** (R, verified)
- `RecordComparisonRequest` is `{playlist_id, track_a_id, track_b_id, winner_id}`; no timestamp. (R)
- `/health` checks the DB and returns JSON; the mobile settings probe accepts any 2xx. (R)

### Mobile app structure

- `createPlayerStore(deps)` in `shared/` is used by web and mobile. `play`, `pause`, `resume`, `next`, `prev`, `seek`, `toggleShuffleSmooth`, `setSortOrder`, `setActiveDevice` call `/player/*`; only pause/resume/next/prev/seek have optimistic rollback, guarded by `lastStateSeq`. `pendingLocalAdvance` is a server-ack flag. WS `sync:full`, slim updates and device broadcasts write straight into the store, and an in-flight queue fetch can replace the queue. (R)
- The server queue window is 100 tracks (`queue_manager.py:17`).
- React Query (`QueryClient` in `mobile/app/_layout.tsx`) is in-memory. Organizer mutations are inline `useMutation` closures; organizer rollback restores whole-session snapshots. The organizer screen loads the session via a create-or-resume **POST** and queries track metadata with the whole id set as the key. (R)

## Architecture

```
 UI (player, playlists, organizer)
   |
 Read model ── server snapshot (React Query, prepared + persisted to files)
   |           + projection of pending local commands on top
   |
 Outbox ────── durable local command log (one table/file, single drainer)
   |           -> /api/offline/commands (transactional, receipts) on reconnect
   |
 Player ────── server store (today, unchanged)  |  local player controller (mobile only)
   |           one RNTP driver, explicit ownership flag, generation fencing
   |
 Audio ─────── resolvePlaybackUri(track): SAF content:// if indexed, else stream URL
```

### Decision 1: how the app reaches the files

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. SAF tree (pick)** | Pick the Syncthing Music folder once; index recursively; play `content://` URIs | No broad permission; relpath from document id on the AOSP provider; already in `expo-file-system` | Thousands of MIME lookups via Expo's listing; provider-specific id parsing; needs the RNTP patch |
| B. MediaStore | `expo-media-library` audio query (`READ_MEDIA_AUDIO`) | One query for all audio; size/duration included | New dep + permission; depends on MediaStore scanning Syncthing files; `.nomedia` hides folders |
| C. Raw file paths | `file:///storage/emulated/0/Music/...` | Simplest URIs | Needs all-files access on Android 11+ |

Pick A. If the Expo walk misses the budget (< 15 s cold on the Pixel), first replace it with a small native module that runs one `DocumentsContract.buildChildDocumentsUriUsingTree` query per directory projecting `document_id`, `_display_name`, `mime_type`, `_size`, `last_modified`, on a background thread. Only then consider B.

### Decision 2: how offline writes get back (changed after review)

v1 proposed generic `Idempotency-Key` middleware plus React Query paused mutations. The review showed both are insufficient:

- Middleware caching responses can't make multi-commit handlers safe: a crash between commits, or between commit and saving the receipt, still loses or doubles side effects.
- React Query dehydrates only paused mutations (not in-flight ones with unknown results, not failures), skips `onMutate` on restore, resumes unscoped mutations concurrently, and auto-resumes on reconnect outside our control.

v2 design:

**Phone: one durable outbox, from the first PR that writes anything (history).**
- Storage: an append-only JSON-lines file in `Paths.document` for Phases 3 to 4 (single writer, fsync per append, compacted on drain), moving to an `expo-sqlite` table in Phase 5. Each entry: `{id (uuid), seq, kind, payload, baseRevision?, createdAt, serverId, schemaVersion, attempts, state: pending|sent|done|conflict|failed, lastError}`.
- UI actions are acknowledged after the local append, never after a network call (no `await mutateAsync` spanning a flight).
- One drainer, strictly in `seq` order. Network error or timeout: keep the entry `sent`, retry later with the **same id** (the server receipt makes this safe). Typed conflict/validation error: mark `conflict`, block later entries that depend on the same entity (session/bucket/playlist), let unrelated ones continue. Sync issues UI lists conflicts with retry/discard.
- Namespaced by server identity (`/health` returns a stable `server_id`). Entries for a different server are quarantined, never replayed: numeric track ids mean nothing on another DB.
- Read model = server snapshot + deterministic projection of pending entries. React Query stays for reads only.

**Pi: a command endpoint, not middleware.**
- `POST /api/offline/commands` with a batch; each command applied in **its own SQLite transaction** that: inserts `(command_id, server_id, kind, payload_hash)` into `offline_command_receipts` (PK conflict -> return the stored outcome; same id + different hash -> 422), validates preconditions (entity exists, session active/writable, `baseRevision` where used), applies DB changes, and stores the outcome. One commit.
- Side effects that leave the DB (SoundCloud push, live organizer queue refresh, WS broadcast) run **after** commit, derived from committed state, and are recoverable: SC pushes go through a durable job row, not the in-memory queue; the organizer queue is recomputed from the session under the player lock.
- Commands return desired-state results (`{membership: 'present'}`), not 404/409, for already-applied outcomes.
- Receipts kept 90 days (longer than any plausible offline stretch), pruned nightly.

**Scope by risk:**
- Phase 3 (history): `play.record`.
- Phase 4a: `bucket.assign`, `bucket.unassign` in an existing, **unlinked**, prepared session.
- Phase 4b: `bucket.create` (client uuid, validated parent session), `bucket.rename`, `bucket.delete`, `bucket.setTrackOrder` and `session.setBucketOrder` (full permutation + `baseRevision`, conflict if membership changed), `playlist.addTrack`/`removeTrack` on local manual playlists without a SoundCloud link.
- Later, once side effects have a durable contract: linked buckets, SC-linked playlists.
- Online only: session create/activate/discard, apply/finalize, apply/undo bucket rating, link/pull-linked/sync-soundcloud, playlist creation, comparisons.

### Decision 3: player architecture (changed after review)

v1 proposed a `transport` dependency inside the shared `createPlayerStore`. The review showed the shared store embeds server authority (WS `sync:full`, slim updates, queue fetches, `lastStateSeq` rollback, `pendingLocalAdvance` as a server-ack flag), so a local transport inside it would be overwritten or rolled back by late server events.

v2:
- Leave `createPlayerStore` and the web player untouched.
- New mobile-only `localPlayer` (zustand) in `mobile/features/local-player/`: pure queue reducer (`buildQueue`, `next`, `prev`, `seek`, shuffle with injected RNG, repeat), persisted to a file after every change (queue ids, index, position checkpoint every 5 s).
- `playbackOwner: 'server' | 'local'` decides which store drives the **single** RNTP driver (`usePlaybackEngine`). A thin facade gives existing UI components (`PlayerBar`, `NowPlaying`, `UpNextList`) one interface over both.
- Every ownership switch bumps a `generation`. Async results (queue fetches, POST responses, RNTP events) carry the generation they started under and are dropped if stale.
- Switching to local takes the **actual RNTP item and position**, plus the server queue the phone holds, extended from the prepared playlist snapshot past the server's 100-track window.
- WS keeps updating the server store in the background while local owns playback; it never touches the local queue.
- **Reconnect does not hand back automatically.** Data syncs, local playback continues (paused or playing). The user returns to server playback with an explicit "Resume on Music Minion server" action. A seamless adopt (with server revision precondition, confirmed device registration, exact queue validation and history continuity) is a later, separate feature if wanted (Q6).
- Native queue in local mode: hand RNTP the current + next 2 items so natural transitions, lockscreen and headset next/prev work with JS asleep, and transitions are gapless. If RNTP 5's native queue can't do this cleanly, prove a background JS command path instead before Phase 2 ships.

### Decision 4: connectivity is three separate states (new)

- `apiReachable`: validated `/health` JSON (`status == 'ok'`, matching `server_id`). Gates reads and outbox draining.
- `remoteControlReady`: WS open **and** device registration acknowledged. Gates server playback/remote control.
- `playbackOwner`: local or server (Decision 3). Changes only on explicit user action or when the server becomes unreachable mid-play.
- Manual "Offline mode" toggle forces `apiReachable = false`. React Query's `onlineManager` follows `apiReachable`, not NetInfo.
- On cold launch with no server, the app starts straight into the local player with the last persisted local queue.

## Phases

Effort in focused Claude sessions. Each PR ships an APK through the existing app-update flow and gets tried on the phone before the next starts.

### Phase 0: RNTP upgrade + spikes (1 session) -> PR 1

1. **Upgrade `@rntp/player` 5.0.0 -> 5.13.0.** This is worth shipping on its own: it is a regression-risk change to today's online playback. Read the 5.1 to 5.13 release notes for API changes (`setMediaItem`, `setCommands`, event names, `registerBackgroundEventHandler` vs the new `registerRemoteHandlers`). Re-run the existing Maestro playback flows and `playbackEvents` tests; check background advance and lockscreen controls on the Pixel online before anything offline. No patch-package needed. Keep `cacheMaxSizeBytes` unset.
2. **On-device playback matrix** on the Pixel 9 Pro with real files from `EDM/2026`: MP3, M4A, WAV, AIFF. For each: start, cold seek near the end, repeated seeks, screen off 10 min, lockscreen play/pause, headset unplug pauses, HTTP fallback still works.
3. **SAF walk.** Pick the `Music` root, time a full Expo walk of `EDM/2026` (~600 files, ~10 folders: should be quick), compare 20 random derived relpaths to DB paths. Test re-pick, revoked grant (clear in Android settings), and a file replaced by Syncthing at the same path.
4. **Native queue check.** Use 5.13's native queue: 3 local items, advance with JS backgrounded, lockscreen next/prev via `registerRemoteHandlers`.

Exit: timings and results appended here. If 5.13 can't play `content://` on the Pixel, fall back to the 5.0.0 patch described in the findings.

#### Phase 0 results: RNTP upgrade (2026-11-30, branch `feat/rntp-5-13`)

What changed:
- `@rntp/player` pinned to exact `5.13.0` (Media3 1.9.2 -> 1.11.0, adds `media3-exoplayer-hls`). No JS API we call was removed or renamed; event names are unchanged.
- `setupPlayer` now passes `autoUpdateMetadataFromStream: false`. 5.13 defaults it to true, which lets ICY/ID3 tags overwrite our DB title/artist on the lockscreen. `cacheMaxSizeBytes` stays unset.
- 5.0.0 bug found: its headless task passed the raw `{ event, payload }` bundle to our background handler, so `event.type` was undefined and background Ended/Error were dropped. 5.13 normalizes to `{ type, ...payload }`, so the background handler now actually runs. Background advance probably only worked before because the foreground listener still caught events while the process counted as foreground.
- `handlePlaybackEvent` returns its work promise and the background handler awaits it. 5.12+ holds a wakelock (5s) only while that promise is pending.
- RN/Expo fit: SDK 55 prebuild has `newArchEnabled=true` and RN 0.83 is bridgeless. `MainApplication` exposes `reactHost`, which only matters if we later opt into `autoStartJs`.

Verified: `tsc --noEmit`, eslint (0 errors), vitest 174/174 (2 new), `expo prebuild --clean`, `assembleDebug` and `assembleRelease`. Maestro on the `mm_test` emulator against a hermetic snapshot backend: 00, 02, 05, 06, 07, 08, 09 and 10 pass (10 flaked once on the shade swipe and passed on re-run). The notification showed the DB title.

Still needs on-device testing (Pixel, online): MP3/M4A/WAV/AIFF start and play, cold seek near the end and repeated seeks, screen off 10+ min with auto-advance, lockscreen play/pause/seek, background advance across several tracks, and headset unplug pauses. Offline `file://`/`content://` playback is untested until Phase 1.

### Phase 1: local-first audio resolution (1 session) -> PR 2

Works online and offline; online it saves data and survives Tailscale hiccups.

Backend:
- `library_relpath: str | None` on track payloads (playlist tracks, player queue/state, organizer session tracks, search). Pure helper computing it from `local_path` against `config.music.library_paths`; `None` outside a root. Tests include the lowercase outliers.
- `server_id` in `/health` (generated once, stored in `library_state` or similar).

Mobile (`features/local-library/`):
- `relpath.ts` (pure): verify provider authority `com.android.externalstorage.documents` and that the document id starts with the picked root's id + `/`; decode once; NFC; split on `/` with segment-boundary checks. Index keyed by NFC relpath. Case-insensitive fallback only if it maps to exactly one file; ambiguous matches are dropped and logged.
- `indexer.ts`: walk in the background; skip `_Serato_*`, `.stversions`, `.stfolder`, `*.sync-conflict-*`, non-audio. Keep the original URI for playback. Write the index to a JSON file in `Paths.document` (AsyncStorage rows cap near 2 MB on Android). Store `rootUri`, `indexedAt`, count.
- Settings "Local music": pick folder, count, last indexed, Re-index. Auto re-index on start if > 24 h old.
- `resolvePlaybackUri(track)` replaces `resolveStreamUrl(track.id)` in `usePlaybackEngine.ts` and `playbackEvents.ts` (keep the e2e bad-stream seam).
- Playback is keyed by a playback instance id, not track id alone. A local-URI error skips the HTTP reauth probe: retry once via stream URL if the API is reachable, else skip; drop that relpath from the index.
- "On device" dot on track rows and up-next.

Tests: relpath (encoded spaces, unicode, `%2F` inside names, case collisions, foreign provider rejected), resolver precedence, index filters. Fixture-backend test that playlist and player payloads carry `library_relpath`. Done when: playing `2026` online produces zero `Streaming local file` lines in the pi logs.

### Phase 2: independent local playback (1.5 to 2 sessions) -> PR 3

1. Connectivity states (Decision 4) and the manual toggle.
2. **Prepared playlists:** a "Prepare offline" screen (default: `2026`, recently played, pinned). Fetch each playlist's track list with read APIs, store as snapshot files in `Paths.document` with `fetchedAt`. Show "x of y on device", snapshot age, total size. Refresh selections on every start while the API is reachable.
3. `localPlayer` store + queue reducer + persistence (Decision 3). Sources: prepared playlist snapshot (shuffle/sort), or the current server queue extended from the snapshot.
4. Playback facade + generation fencing + single RNTP driver; native 3-item queue in local mode.
5. Mid-play loss of the server: switch owner to local from the actual RNTP item/position; nothing restarts.
6. Reconnect: no takeover. Show "Resume on server" in the player.
7. Lockscreen artwork offline: pass no `artworkUrl` in local mode; check whether Media3 fills artwork from embedded tags. If not, defer to Phase 5.
8. Local history recorder writes completed-play records to an in-memory buffer only (persisted in Phase 3).

Tests: reducer (deterministic shuffle, end of queue, prev within 3 s restarts), generation fencing (late POST failure, late queue fetch, `sync:full` and device broadcasts during local ownership, Ended + Next racing the switch), queue restore after process death. Maestro: emulator with test files pushed to `/sdcard/Music/EDM/...`, hermetic snapshot backend, `adb shell cmd connectivity airplane-mode enable`, cold launch offline, natural transition, lockscreen next.

Done when: airplane mode for an hour, cold-launch the app, play `2026` shuffled with the screen off using lockscreen/headset controls, kill the app, relaunch, resume where it was.

### Phase 3: durable outbox + history import (1 to 1.5 sessions) -> PR 4

- Outbox module (Decision 2) with drainer, server namespacing, Sync issues row in settings.
- Play recording: one `play.record` command per completed play: `{id, trackId, startedAtUtc, endedAtUtc, listenedMs, endReason, sourceType, playlistId}`. `listenedMs` comes from native playback checkpoints (pauses, seeks and buffering excluded). The active play is checkpointed to a file so process death yields a play ending at the last checkpoint.
- Ownership of a play spanning a disconnect: whoever owned `playbackOwner` when the play started records it. Server-owned plays are never recorded by the phone.
- Backend `POST /api/offline/commands` with receipts table, handling `play.record` via a new `import_play(track_id, started_at, ended_at, listened_ms, reason, source_type)` that inserts one completed row with explicit times in one transaction (no 15-minute dedup; the command id is the dedup).
- Delete the no-op `/tracks/{id}/scrobble` and its callers.

Status contract (as built in PR #136): per-command `applied | duplicate | conflict | invalid | mismatch | unsupported` inside an HTTP 200; `mismatch` = same id, different payload; `unsupported` = unknown kind, no receipt stored, client keeps it pending and retries after a server upgrade; an unexpected server error returns HTTP 500 with no receipt, so the client resends the same id.

Outbox durability follow-up (PR fix/offline-outbox-durability): the batch carries `expectedServerId`; a pi that isn't that server answers HTTP 409 `{error: 'server_mismatch', serverId}` before any write, and the client restores the batch and re-probes (each drain run pins one validated client + identity). Conflict/invalid entries are fixed by **Reissue** (new id, same payload, same seq); same-id resend is only for ambiguous `sent`. A `sent` entry first sent more than 80 days ago (`STALE_SENT_AFTER_DAYS`, below the pi's 90-day `RECEIPT_RETENTION_DAYS`) becomes `stale` and needs Reissue or Discard. Outbox and player-checkpoint files are numbered generations (`<stem>.gen-<n>.json`, sealed with a length footer); reads never write.

Tests: pytest for receipts (duplicate id -> one row, same id different payload -> mismatch, concurrent duplicates serialize), explicit timestamps preserved. Vitest for the drainer (lost response -> same id resent, conflict blocks dependents only, server mismatch quarantines). Kill-and-restart test for the outbox file.

### Phase 4: offline curation (2 to 3 sessions) -> PRs 5a, 5b

- 4a: prepare organizer sessions through read-only endpoints (add `GET /buckets/sessions/{id}` usage instead of create-or-resume; prefetch track metadata keyed by track id, not by the whole id set). Commands `bucket.assign`/`bucket.unassign` for unlinked sessions; organizer UI reads the projection; organizer playback in local mode = unassigned tracks of the projected session.
- 4b: create/rename/delete bucket, absolute orders with `baseRevision`, manual playlist add/remove (no SC link). Backend validates full permutations and returns typed conflicts. Mobile stops calling `move` and `shuffle` endpoints in favour of client-computed absolute orders.
- Existing organizer rollback (whole-session snapshot restore) is replaced by the projection: a failed command just drops out of the projection.
- Assigning the currently playing track must not interrupt or advance it (server side: recompute queue from committed state, keep current item).

Tests: pytest per command (preconditions, conflicts, crash between DB change and side effect leaves a recoverable job). Maestro: offline organizer flow (assign 3, create bucket, reorder, kill, relaunch, reconnect, assert pi state).

Done when: a full flight of organizing a prepared session matches the pi after landing, and the Sync issues list is empty or explains each conflict.

### Phase 4c: offline comparisons (1 to 1.5 sessions) -> PR 7

Kevin's most-used curation surface right now (146 comparisons in 30 days on `NYE 26 - Top Tracks`), and cheap to take offline:

- **Prepare:** for each prepared playlist, snapshot its tracks with `rating`, `comparison_count`, `wins` from `playlist_elo_ratings`, plus the compared pairs touching those tracks from `playlist_comparison_history` (global, matching the server's "compared in any playlist counts" rule). New read endpoint `GET /api/comparisons/offline-snapshot?playlist_id=`.
- **Pair picker on the phone:** port `get_next_playlist_pair` (`domain/rating/database.py:374`) as a pure function: 10 lowest `comparison_count`, random pick, partner = lowest-count track not yet faced, injected RNG. Includes locally pending comparisons so pairs don't repeat offline.
- **Local ratings:** apply the same ELO update locally for display (port `update_ratings`), as part of the projection.
- **Command `comparison.record`** `{id, playlistId, trackAId, trackBId, winnerId, comparedAtUtc}`. Replay in `seq` order (ELO depends on order). The server recomputes ELO from its current ratings, not the phone's numbers, and writes `compared_at`. Pair already compared since snapshot (another device): accept and record anyway; it is a real judgement.
- **Undo offline:** if the command is still `pending`, drop it from the outbox; if already applied, enqueue `comparison.undo` referencing the command id (server maps to its comparison row via the receipt).
- **Interaction with `applyBucketRating`:** that writes the same ratings and stays online only, so offline comparisons never race it.
- Comparison playback (A/B autoplay) uses the local player and local files; only playlists with both tracks on the phone are offered, otherwise the pair picker filters to on-device tracks.

### Phase 5: PowerAmp replacement (plan separately after Phase 4)

Priorities, in order:
1. Folder browsing and library search over the existing local index + prepared metadata.
2. Repeat modes, shuffle behaviour parity, reliable background controls, gapless everywhere.
3. Artwork cache for prepared tracks.
4. Only if earned: a SQLite mirror with an ordered change cursor + tombstones + full-resync path (bare `updated_at` misses tied updates).

Out of the flight release: EQ, widgets, Android Auto (RNTP 5.13 supports it, so it gets cheaper later).

## Offline feature map

Every feature that works offline needs the same three pieces:

1. **Prepared data:** a read-only snapshot fetched while online (the "Prepare offline" screen decides what).
2. **Local logic:** whatever the server normally decides (queue order, which pair to compare next, what's unassigned) rerun on the phone as pure functions over the snapshot + pending commands.
3. **Commands:** each write is an outbox command with a server handler that is transactional and safe to replay.

Phases 2 to 3 build the shared machinery once (snapshots, outbox, command endpoint, receipts, projection). After that each feature is mostly its own snapshot + logic + handlers.

| Feature (mobile screen) | Offline? | Phase | Notes |
|---|---|---|---|
| Player, queue, up next | Yes | 2 | Local player + native queue |
| History backfill | Yes | 3 | `play.record`, real timestamps |
| History screen | Partial | 3 | Server history + pending local plays from the outbox |
| Playlists list / playlist tracks | Yes (prepared) | 2 | Snapshot files |
| Playlist add/remove track | Yes | 4b | Manual, non-SC playlists only |
| Organizer (buckets) | Yes (prepared sessions) | 4a/4b | Session create and apply online only |
| Comparisons | Yes (prepared playlists) | 4c | Local pair picker + `comparison.record` |
| Smart playlists | Read only | 2 | Snapshot of materialized tracks; filter edits online only |
| Home | Partial | 2 | Show prepared playlists and recent local plays; server stats hidden |
| Feed, stories, follow suggestions | No | | SoundCloud data and actions; nothing to do offline |
| Artist pages | No | | Mostly SoundCloud data |
| Settings, app update, import | Online | | Local music + offline sections work offline |

### Phase 6 (optional): downloads for tracks not on the phone

SoundCloud monthly playlists are 0% local. Download into `Paths.document/audio/` with an LRU quota; the resolver checks downloads after the SAF index (Q5).

## Command catalog

| Command | Phase | Today's endpoint | Replay-safety work |
|---|---|---|---|
| `play.record` | 3 | none (history is server-driven) | New `import_play` with explicit times, receipt dedup |
| `bucket.assign` | 4a | `POST /buckets/{b}/tracks/{t}` | Transactional handler; desired-state result; no duplicate emoji/link effects; unlinked buckets only at first |
| `bucket.unassign` | 4a | `DELETE /buckets/{b}/tracks/{t}` | Single transaction incl. any cleanup; absent = success |
| `bucket.create` | 4b | `POST /buckets/sessions/{s}/buckets` | Client uuid, parent session validated |
| `bucket.rename` / emoji | 4b | `PATCH /buckets/{b}` | Last write wins |
| `bucket.delete` | 4b | `DELETE /buckets/{b}` | Absent = success |
| `bucket.setTrackOrder` | 4b | `POST /buckets/{b}/tracks/reorder` | Full permutation + `baseRevision`; replaces shuffle |
| `session.setBucketOrder` | 4b | (new) | Replaces `move`; full permutation + `baseRevision` |
| `playlist.addTrack` / `removeTrack` | 4b | `POST/DELETE /playlists/{p}/tracks/{t}` (409 on already-in/out) | Desired-state result; manual, non-SC playlists only |

## Risks

- **RNTP patch upkeep** on every upgrade. Small patch; file an upstream issue asking for `DefaultDataSource`.
- **Two player stores behind one facade.** More code than a transport seam, but it keeps the web player untouched. Fencing tests are mandatory.
- **Path drift** between laptop renames, phone index and pi `local_path`. Stream fallback, re-index on start, the on-device dot.
- **Syncthing conflict copies** never indexed.
- **Stale snapshots.** Show snapshot age; refresh on every online start; `baseRevision` turns stale reorders into visible conflicts instead of silent damage.
- **Battery.** Re-index only when > 24 h old or on demand.
- **Scope creep** toward a full DB mirror before the flight use case works.

## Open questions for Kevin

- Q1: Answered: only `EDM/2026` is on the phone.
- Q1b: Worth syncing more folders to the phone later (e.g. the folders behind StonedWithHeadphones and BassHeadsDelight)? Purely a Syncthing ignore change; the app picks them up on re-index.
- Q2: Automatic offline detection plus a manual toggle (proposed), or toggle only?
- Q3: Fine with "apply session" and bucket rating staying online-only (comparisons now go offline in 4c)?
- Q4: OK to keep new-playlist and new-session creation online-only?
- Q5: Do you want SoundCloud monthly playlists on flights (Phase 6 downloads)?
- Q6: On reconnect, OK that the phone keeps playing locally until you tap "Resume on server"?

## PR sequence

1. Phase 0: RNTP 5.13 upgrade (ships even if nothing else does) + spike results.
2. Phase 1: `library_relpath`, `server_id`, local index, resolver.
3. Phase 2: connectivity states, prepared playlists, local player, facade, native queue.
4. Phase 3: durable outbox, command endpoint + receipts, play import, scrobble removal.
5. Phase 4a: assign/unassign offline on unlinked prepared sessions.
6. Phase 4b: remaining bucket commands, absolute orders, manual playlist membership.
7. Phase 4c: offline comparisons. Can go before 4a/4b if comparisons matter more on flights than the organizer; it only depends on Phase 3.

## Review log

GPT-6.2 Sol review of v1 (2026-11-30), all accepted:

- CRITICAL: history import via `start_play(now=)` would stamp wrong times and could overwrite real plays (verified: INSERT uses `datetime('now')`). -> dedicated `import_play`.
- CRITICAL: response-caching idempotency middleware can't protect multi-commit handlers with external side effects. -> transactional command endpoint with receipts; post-commit durable side effects.
- HIGH: transport seam inside the shared store fights WS reconciliation and rollback. -> separate mobile local player, facade, generation fencing.
- HIGH: automatic reconnect handoff via `/player/play` rebuilds queue, closes history, may pick index 0. -> removed from v1; explicit user action.
- HIGH: React Query paused mutations aren't a durable outbox. -> custom outbox; React Query for reads only.
- HIGH: absolute orders and client ids don't resolve concurrent edits; session create parks the active session. -> `baseRevision` + permutation validation; session create online-only.
- HIGH: op catalog overstated idempotence (assign side effects on duplicates; playlist 409s, verified). -> desired-state results; linked/SC writes deferred.
- HIGH: RNTP cache placement wrong for synced files. -> DefaultDataSource outside the cache.
- HIGH: Phase 2 couldn't pass a cold-start test (in-memory cache, create-or-resume POST, single native item). -> prepared snapshots in Phase 2, native queue, restore tests.
- MEDIUM: SAF id parsing is provider-specific; listing costs one MIME query per child. -> provider validation; native child query fallback.
- MEDIUM: API reachability, WS readiness and playback ownership conflated. -> three states, server identity namespacing.
- MEDIUM: PR slicing delayed acceptance tests. -> resequenced as above.

GPT-6.2 review of the combined offline build, snapshot consistency (2026-11-30), fixed in `fix/offline-snapshot-consistency`:

- CRITICAL: prepared snapshots were read by id without checking their server. -> files and indexes stored per server (`srv-<server_id>--<name>`, legacy files migrated on hydrate), reads accept only files stamped for the known server, comparison/organizer commands carry the snapshot's `serverId`.
- HIGH: snapshots forgot successful writes (parallel replay + refresh, success inferred from an entry disappearing, so discarded entries folded in). -> applied journal in the outbox file (moved there by compaction in the same atomic write), acked by the snapshot writer once its file shows the outcome; a fetched snapshot is rejected when a write for that entity was in flight or landed during the fetch (`appliedJournal.judgeFetch`); reconnect drains before it refreshes; organizer session writes are serialized.
- HIGH: online organizer actions could run before the session's assigns reached the server, and settled-entry reconciliation refetched with the create-or-resume POST. -> the open session refetches with the read-only GET; apply, finish, reorder/shuffle, delete/move bucket and session switches wait (15 s, "Syncing…" in the status bar) for the session's outbox entries and stop with a message on a conflict.

Second GPT-6.2 review of the combined offline build, snapshots/outbox/organizer (2026-11-30), fixed in `fix/offline-round3-snapshots`:

- CRITICAL: a refresh captured server A's id, then read pages through the mutable default client, so a switch to B mid-refresh could stamp B's rows as A. -> probes record the URL they validated (`serverBaseUrl`); every refresh, drain and organizer GET pins a `ServerTarget` (id + URL) and reads through a client built for it (`connectivity/pinnedReads.ts`); before each write the validated id is re-checked and a changed server discards the run. Live organizer copies carry their server id; saving one into a prepared file requires the same server.
- HIGH: a GET read before an assign committed could land after the fold acked the journal record and pass the freshness check. -> the outbox keeps a monotonic applied counter (`appliedCount`, `appliedSeq` per record); each fetch captures it before its request (`FetchWindow.appliedMark`); acking raises a per-entity settled mark that outlives the record, and `judgeFetch` rejects a fetch whose mark is below it. The live organizer GET refetches (up to 2x) instead of showing such a copy.
- HIGH: Finish/Apply settled against the UI mirror, published after the durable append, so it could see 0 pending mid-enqueue. -> one per-session gate (`createSessionGate`): membership writes (outbox appends and linked-bucket REST calls) and membership-dependent actions take the same lock, and the actions settle on the outbox file inside it. Deleting another session settles that session.
- MEDIUM: the journal cap evicted unacknowledged records silently. -> eviction leaves a `coverageLost` mark per entity, cleared only by a snapshot read after the eviction; offline comparison refuses a playlist with a mark until it is refreshed.
- MEDIUM: generation storage picked/pruned by JSON syntax only, failed a committed write when cleanup failed, and migration could delete an unreadable legacy file. -> the outbox's full schema check decides which generation to read and which older copy to keep; a prune failure after the write is a logged warning; migration deletes a legacy file only after its scoped copy reads back identical, and keeps the legacy index (retrying) until every file moved.
- MEDIUM: a server switch while online left the new server's queue idle. -> drain + refresh run whenever the validated target changes (`needsResync`), and drain backoff belongs to the server that failed.

## E2E results (final combined build, 2026-11-30)

One release APK from `fix/offline-final-e2e` (base `feat/offline-integration` at 9d2c250, so #148-#152 and #154 are in), built with `EXPO_PUBLIC_API_URL=http://10.0.2.2:8642/api` and `EXPO_PUBLIC_E2E=1`. Ran on `mm_test` (`-memory 4096`, animations off, `MAESTRO_DRIVER_STARTUP_TIMEOUT=120000`, one `maestro test` process per flow). No pi access. The previous run (PR #153) covered the build before #148-#152 and #154.

**Setup.**
- Backend: a scratch copy of `~/backups/music-minion/laptop-20261021-200948.db`, migrated v69 -> v81 on startup. Uvicorn on `:8642` with `MUSIC_MINION_DB_PATH` set, an empty `XDG_DATA_HOME`, and `web.backend.sc_feed_worker.start_feed_worker` stubbed to a no-op.
- Seed: `mobile/.maestro/hermetic/seed_combined.sql`, applied after the first startup.
  - "E2E Compare" (id 3, manual, pinned, 5 tracks) is the offline picker's first row.
  - "E2E Organizer" (id 5, 8 tracks, newest activity) has an active session with two unlinked buckets.
  - Default offline selection is 2026 + E2E Compare.
  - To rerun `organizer_offline` on the same DB: `DELETE FROM bucket_tracks WHERE bucket_id LIKE 'e2e%'`.
  - "E2E Compare" has only 10 pairs and each `offline_comparison` run uses 3-4, so the third run on one DB ends in "Ranking complete". Reset with `DELETE FROM playlist_comparison_history WHERE playlist_id = 3; DELETE FROM playlist_elo_ratings WHERE playlist_id = 3` (with Pending changes at 0).
- Device: the 8 seeded files pushed to `/sdcard/Music/<library_relpath>` (config root `~/Music`, so paths start at `EDM/`). `hermetic/setup_local_music.yml` picks `/sdcard/Music` through the SAF picker. Run it after install and after anything that clears state.
- `adb shell pm clear com.musicminion.app` before the run when the device has data from an earlier backend. Otherwise the old install's crashed play shows up as "Other server · play.record" under Pending changes, and `offline_comparison` fails its "Pending changes (0)" precheck. Holding it is correct, since the play belongs to the old server's id.
- Flows that write data need `-e MM_HERMETIC_BACKEND=1`.

**Flows (final APK, all passing; the clean `pm clear` run in suite order caught the `offline_comparison` toggle issue below, and 11 -> offline_comparison passed after the fix):** 00, 02, 05, 06, 08, 09, 10, 11_offline_local, hermetic/offline_comparison, hermetic/organizer_offline, and the new process-death pair through `mobile/scripts/e2e-process-death.sh` (crash and force-stop).

**Backend state checked after the offline flows.**
- 11: one imported `radio_history` row per local play, each with `client_play_id` set and the phone's timestamps: prev, completed, the play killed by `stopApp` closed as `interrupted`, and the restored play closed as `stop` at handback. The server row of the taken-over track was closed at the takeover mark (`previousPlayEndedAtUtc`). The few seconds the phone played that track after takeover are not recorded. That matches the design: the takeover item belongs to the server.
- Comparisons: 3 `playlist_comparison_history` rows on playlist 3 per run, with the offline vote times. The undone vote never reached the server. Each pair change ended the running A/B preview, which produced 5 imported `play.record` rows per run (`new_play`, about 2 s each). The last preview of a run comes back as `interrupted` at the next launch.
- Organizer: 3 `bucket_tracks` rows in "Keep", 3 applied `bucket.assign` receipts, `assigned_count` 3.
- Pending changes reached 0 after each offline flow.

**New: process death while local playback runs in the background** (`hermetic/process_death/*.yml` + `scripts/e2e-process-death.sh`). Part 1 plays online, goes offline so the phone takes over, skips once so the current item is a play the phone records itself, lets it pass 0:20, and presses Home. The script then kills the process. Part 2 opens the app without another force-stop. It checks that the queue is back at slot 2, paused at the checkpoint, and stays put for 6 s. Then it checks that play resumes from there, and it hands back to the server.
- `am kill` and `am kill-all` do nothing: a process with a playing foreground service is never killable that way. Maestro's `killApp` is `am kill`, so it can't drive this case.
- `am crash` kills the process like an LMK kill or a native crash would. Android logs "Scheduling restart of crashed service ... TrackPlayerPlaybackService" and starts a new process with no Activity. That is the headless `index.js` path: the playback session registers, no app tree loads, and no notification shows (the native queue is empty, so no event boots JS). Opening the app then restores the persisted queue paused at the checkpoint (`loadPersisted`). Backend: the crashed play imported as `interrupted` with `position_ms` = the last 5 s checkpoint (24995), then the restored play imported as `stop` at handback.
- `am force-stop` while backgrounded (Settings > Force stop): no service restart. A cold start restores the same way, with the same rows.

**Fixes.**
- `offline_comparison.yml` failed on the clean run in suite order. 11 leaves its last track playing, the takeover keeps it, and when that track was card A, the first tap on A paused it (the card toggles a current track, which is intended). The flow now taps A again when A isn't playing after the first tap.
- `offline_comparison.yml`: the pending range now allows 1-5 preview plays (`[4-8]` entries). With #152 every pair change ends a preview, and 5 showed up on every run.
- `10_background.yml`: the first notification-shade swipe after Home sometimes doesn't open the shade on the headless emulator (1 failure in 4 runs). The flow swipes once more when the title isn't visible.
- No app or backend code changed. Unit and backend suites: vitest 706/706, `tsc --noEmit` clean, eslint 0 errors (3 old warnings), pytest `web/backend/tests tests/web` 878 passed.

**Found, not changed.**
- The emulator clock ran 10.7 s behind the host. So local `ended_at` times look about 11 s before the server row that the handback opens. This is a test artifact; phones sync time over NTP. Comparing phone and server timestamps on the emulator needs that offset.
- `start_play`'s 15-minute dedup still reuses a closed live row (#148 only exempts imported rows). Replaying a track within 15 minutes of an earlier live play reopens that row, and the next end or handback overwrites its `ended_at` and `position_ms`. In this run, row 10979 (11's server play) was rewritten 3 times by the later process-death runs. This merge behavior predates the offline work. It matters more now, because handback closes rows at an exact `previousPlayEndedAtUtc`. Should the dedup skip rows that already have an `ended_at`?
- The crashed play is closed at its last checkpoint (progress every 5 s), as designed.
- Still open from the last run: a prepared organizer session deleted on the server returns 404 on every refresh and is never pruned. (Fixed in `fix/offline-device-bugs`: a 404 drops it from the selection.)
- Test hygiene: `am force-stop com.google.android.documentsui` before the run (a leftover picker made `expo-share-intent` restart MainActivity and broke 10).

**Can't be emulated (real Pixel only).**
- A real LMK kill under memory pressure. `am crash` takes the same restart path, but the timing and Android's restart backoff after repeated kills differ.
- Swipe-away from recents while playing (by design the service survives and the next transition boots JS headless). Not tested: the recents gesture isn't reliable under Maestro on the headless emulator.
- Lockscreen and headset next/prev after a headless restart, before the app is opened.
- SAF picker on the real Syncthing folder.
- `content://` playback of MP3, M4A, WAV and AIFF.
- Screen off for 1 h with natural transitions (Doze).
- Embedded artwork on the lockscreen for local items.

## Pixel 9 Pro device run fixes (`fix/offline-device-bugs`, 2026-12-05)

- Launcher reopen after Back (process alive for the playback service) showed setup: root Stack now anchored on `(main)`.
- Queue rows showed a UUID: `track.emojis[0]` was a custom emoji id. Rows show the first Unicode emoji only.
- Lengths: playlist tracks and `/tracks/lookup` return `duration`; the player falls back to RNTP's duration. Snapshots prepared before this keep no lengths until the next refresh.
- Media-key play/pause in server mode now goes through the store (POST) via RNTP `play`/`pause` remote handlers.
- `radio_history` rows with `end_reason='skip'` and no `ended_at` were open plays: the column defaulted to `'skip'`. v82 inserts NULL and clears open rows. A row stays open until the next play/next/handback closes it, as before.
- Prepared organizer sessions that 404 are pruned.
- Not run: Maestro (no emulator was attached, only the phone).
- Re-verified on the Pixel (2026-12-07): reopen after Back shows Home with playback running; rows show lengths and no UUIDs; local mode shows a real length and seeking works (0 stream requests); a media-key pause in server mode shows Play and POSTs `/player/pause`.
- Found then: tapping a Home queue row sent `{type: 'track'}` with no ids, which the server resolves to an empty queue (400 "No tracks in queue"). Same code on `main`. Queue rows now send a `feed` context with the ids from the tapped row onward, like search results.
- Replay dedup (Kevin, 2026-12-07): `start_play` reuses a row inside the 15-min window only while it is still open. A replay after the earlier play ended gets its own row, so `end_play` no longer overwrites the first listen. Comparison playback keeps merging A/B switches, but only into rows that same comparison pair wrote (`_start_live_play`), so a preview never overwrites a regular listen.
