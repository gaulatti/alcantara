# Media library architecture

Alcántara has one media library. Every playable or displayable file has one
canonical `MediaAsset`; its physical type, capabilities, and labels answer
different questions and must not be collapsed into one enum.

## Physical type, capability, and label

`MediaAsset.mediaType` describes the bytes: `IMAGE`, `AUDIO`, or `VIDEO`. It is
stable even when the asset gains another use.

`POST /uploads/clip` accepts multipart MP4 uploads with both `video/mp4` MIME
and a `.mp4` filename (case insensitive), up to 200 MiB. It requires the existing
`upload.create` permission and a caller team. After storing the original bytes,
it creates a standalone `MediaAsset` with that team, `mediaType: VIDEO`, the
original filename as its name and the stored public URL as `sourceUrl`. The
response includes `assetId` alongside the usual upload fields. A clip is VIDEO
bytes, with no new `MediaAssetKind` or playback capability. Standalone VIDEO clips use the existing
`media.read` permission for catalog and label listings and retrieval, and
`media.manage` for label assignment and deletion, within the caller's team.
VIDEO assets with typed capabilities keep their capability-specific permissions
(for example, transitions require stinger permissions); media permissions do not
grant access to them. No clip-specific grants are introduced. Stingers continue to accept WebM under their existing rules.

Clip uploads do not transcode or analyse the file, import from a URL, or add
player, scene or MCP behavior. Invalid MIME, extension or size returns 400 before
storage. Storage failure creates no row; a database failure fails the request
and can leave an unreferenced object, since S3 and PostgreSQL do not share a
transaction. Existing bounded HTTP metrics cover upload success and rejection;
this change adds no metric or label.

Typed capability records describe what an asset can do. The current capability
set is instant audio, scene-background audio, song playback, and video
transition. Capabilities are additive: one audio asset may be both an instant
and a background without duplicating its file or identity. Capability-specific
data remains typed, such as instant volume, song artist and duration,
background default volume, or transition cut point.

A song's audio and cover art are two assets: the audio asset carries the song
capability, while the cover is an image asset with a derived cover capability
and a typed reference from the Song record.
The legacy `coverUrl` remains populated for radio and now-playing compatibility.

`MediaLabel` describes how operators classify media. Examples include `80s`,
`90s`, `Headlines`, `Sponsor`, and `Christmas`. A label is not a media asset or
a capability: it has no URL, codec, playback lifecycle, or enabled state. Every
asset may have zero or more labels, and `MediaAssetLabel.position` supplies a
stable order where a consumer such as a slideshow needs one.

There is deliberately no new collection table. The operator workflow is to
upload media, then apply one or more labels inline or in bulk. Every media label
selector can create a label in place; the new label is selected immediately so
the operator can finish the upload or bulk action without leaving the workflow.
The library and scene label selectors load every page of the label catalog, so
labels beyond the first 200 remain available after a refresh.
Bulk image uploads apply label assignments in order. Each backend replacement
locks the affected label before allocating its next position, so concurrent
operators cannot assign the same position to different assets. If image creation
succeeded but a label request failed, the image remains in the library; edit the
existing image and save its labels instead of uploading it again.
A slideshow selects an image label and resolves its enabled image assets in
label order.

The Media library follows the selected show's physical output. Radio shows
expose only Audio and Labels and canonicalize visual Media URLs back to Audio.
TV and Simulcast shows retain Images, Audio, Video, and Labels. Radio song cover
images remain canonical image assets and continue to appear in song and
now-playing interfaces; hiding visual library tabs does not remove or rewrite
those assets.

## Canonical identity and compatibility

`MediaAsset` owns the stable string ID, physical type, display name,
producer-supplied source URL, enabled state, and timestamps. Deterministic IDs
remain `image:<id>`, `audio-clip:<id>`, `song:<id>`, and `transition:<id>` while
the specialized tables remain in service.

Existing `Media`, `Instant`, `Song`, and `Stinger` records continue to own their
specialized contracts. Existing song IDs, playlist JSON, cursor semantics,
Palazzo request IDs, radio endpoints, and playback code are unchanged by this
migration. The common catalog reads those typed relations; it is not inserted
into the live radio execution path.

Legacy `MediaGroup` rows are imported as labels with deterministic IDs of the
form `legacy-media-group:<id>`. Writes to an imported label mirror its name,
description, ordered image membership, and deletion to the legacy tables in the
same transaction. Existing scene metadata using `mediaGroupId` therefore keeps
working while new scene edits store `labelId`. The renderer reads `labelId`
first and retains the old media-group path for scenes not yet edited.

## Migration and consistency contract

The production migration is additive: it adds the nullable physical type column and new
capability/label tables, backfills types, song-cover image assets, and legacy
group labels, and makes the old conflated `kind` nullable. It drops no table,
column, enum value, song row, playlist state, or relationship.

The physical type column remains nullable only during this compatibility phase
because the deployment migrates before stopping the previous backend. A media
upload during that overlap can still be accepted, and startup reconciliation
fills its type before the replacement backend becomes ready. A later contraction
migration can enforce the non-null constraint after old writers are retired.

All specialized create and update paths synchronize the canonical row in the
same transaction. Startup reconciliation closes the deployment overlap window,
adds background capability to instant audio referenced by scenes, mirrors
legacy groups into labels, and removes only provably orphaned compatibility
rows. Reconciliation uses a 60-second transaction budget so production-sized
catalogs can complete atomically without inheriting Prisma's five-second
interactive-transaction default. Startup fails if reconciliation fails.

A new mirrored asset takes the team of its row (gaulatti/alcantara#122). After
reconciliation commits, startup gives each asset with no team its row's team, at
most 500 rows per statement, each statement committing on its own, and logs
`Media asset teams filled: N`. An asset that has a team is never changed.

Scene background selection now stores `sceneInstant.assetId` and resolves the
typed background capability directly. Existing scene metadata containing only
`sceneInstant.instantId` remains readable and playable; the control UI maps that
legacy instant to its canonical asset until the scene is edited. New
background-only uploads do not create or appear as Instant records.

The bounded `media-asset-reconciliation` job metric records success and failure
and updates the standard last-success timestamp. HTTP metrics use bounded
`media-assets` and `media-labels` route labels. Metrics never contain asset IDs,
label names, URLs, or other content.
`alcantara_media_label_assignments_total{result}` counts committed asset-label
replacements (`success`) and failed replacement transactions (`failure`). The
only other possible result is `unknown` for unrecognized instrumentation input;
no asset or label identifier appears in this metric.

## Artist labels

An operator attaches a media label to an artist once (gaulatti/alcantara#423, contract C4 of #222),
and everything that needs "this artist's pictures" reads it: the song recipe's slideshow and bumper
and, later, the artist bumper's editor. There is no artist record: `Song.artist` stays free text, and
the link (`ArtistLabel`) is keyed on the same normalised text artist separation, as-run and charts use,
`artistKey(artist) = artist.trim().toLocaleLowerCase()` (`backend/src/artist-labels/artist-key.ts`, the
one definition the radio log generator and the filler use too). It is unique per team and key, stores
the artist as last saved for display, and goes with its label (`ON DELETE CASCADE`).

- `GET /artist-labels` (`media.read`) answers `[{artistKey, artist, labelId}]` for the caller's team.
- `PUT /artist-labels` (`media.manage`) takes `{artist, labelId|null}`; `null` removes the link. A label
  that does not exist or belongs to another team is a 400.
- The backend lookup is `ArtistLabelsService.artistLabelFor(teamId, artist)`. The song recipe calls it with the team that owns the program the recipe runs in (`Program.teamId`), and with the team of whoever asked (console request team, MCP `pompeii.teamId`) when the program has none, as for a program made before #335, which has no `Program` row. With neither (an automatic rebuild of a program with no team) there is no team to look under, so there is no label and no error. It never uses the song's own team: catalog songs carry no team, while links are written under the caller's team (gaulatti/alcantara#464).
- MCP: `media_list_artist_labels` (R) and `media_set_artist_label` (W), with the same permissions.
- Console: the Songs page lists each artist's label, with the label's image count and a warning when it
  has none; saving sets the link for every song by that artist.
- `alcantara_artist_label_writes_total{result}` counts `set`, `cleared` and `rejected` writes (and
  `unknown` for unrecognised instrumentation input); the artist and the label never appear in it.
- Two spellings that differ by more than case and outer spaces stay two artists, as they already are
  for separation. Merging spellings and an artist entity are out of scope.

## Audio analysis

Every `AUDIO` asset (songs and audio clips) is measured once per source URL by
the media analysis job in `backend/src/media-analysis/`, and the result is
stored in `MediaAssetAnalysis`, one row per asset. The job runs in the backend
process from startup; it needs no setting. Uploads, the asset record and its
capabilities are never written by the job, so an analysis failure cannot block
or undo an upload: the asset stays playable and the radio service keeps its
no-analysis path.

**How it runs.** Five minutes after startup, so a deploy's own startup never
competes with it, the job picks the newest audio asset that has no row, whose
row describes another `sourceUrl` (the file was replaced), or whose retry time
has come. It analyses one file at a time (concurrency 1) and polls once a
minute when there is nothing to do. A newly uploaded asset is therefore picked
up within about a minute, and the existing library is backfilled newest first.
Before scheduling anything the job checks that `ffmpeg` and `ffprobe` start; if
either is missing it logs `Media analysis is not scheduled` and does nothing
else.

**Throttle.** The radio backend runs around the clock, so the job keeps to a
fraction of one core:

- **Lowered priority.** At startup the job checks that `nice` can start the
  tools and then runs every `ffprobe` and `ffmpeg` as `nice -n 19`. The
  production and development images are `node:22-alpine`, whose busybox
  normally includes `nice`. The startup log says which applies: `Media
  analysis is scheduled at lowered priority`, or that `nice` is not installed
  and the job runs at normal priority.
- **Duty cycle.** After each run, whether it succeeded or failed, the job waits
  three times as long as the run took (the run includes the download), so it
  is busy at most one part in four: about a quarter of one core. The wait is
  never shorter than 5 seconds or longer than 10 minutes. These are fixed
  constants in `media-analysis.service.ts` (`DUTY_CYCLE_MULTIPLE`,
  `MIN_WAIT_MS`, `MAX_WAIT_MS`, `START_DELAY_MS`), not settings.
- **One thread.** `ffmpeg` runs with `-threads 1`.

**What it measures.** `ffprobe` reads the first audio stream's tags, and one
`ffmpeg` pass (`-threads 1`) runs `silencedetect` and `ebur128` with true peak:

| Column | Source |
| --- | --- |
| `integratedLufs` | ebur128 integrated loudness |
| `truePeakDbtp` | ebur128 true peak |
| `cueInSeconds` | end of a silence that starts the file (cue rule 2, below), else null |
| `cueOutSeconds` | start of a silence that ends the file (cue rule 2, below), else null |
| `ruleVersion` | the cue rule that placed the cues: 3 for the rule below (2 before the clamp described there), null or 1 for analyses made before it (rule 1: -50 dBFS held 0.5 s at both edges) |
| `isrc` | `ISRC` or `TSRC` tag, normalized (`USRC17607839`), else null |
| `musicbrainzRecordingId` | `MUSICBRAINZ_TRACKID` / `MusicBrainz Track Id` tag, else null |
| `fadeInSeconds`, `fadeOutSeconds`, `overlapSeconds` | not measured, always null |

**Cue rule 2 and 3 (gaulatti/alcantara#235).** A silence within 0.05 s of an edge
touches it. The head is a leading run below −50 dBFS held for at least 0.2 s. The
tail is a trailing run below a threshold that follows how loud the song is on air,
held for at least 0.3 s: Palazzo plays a song with gain
`min(target − integrated LUFS, ceiling − true peak)` dB (its defaults: target −16
LUFS, ceiling −1 dBTP; gaulatti/palazzo `src/stream/stream.service.ts:372-385`,
`docs/program-playout.md:142-148`), so the tail threshold is `−45 − gain` dB, in
whole dB within [−50, −35], which is where the song is quieter than −45 dBFS on
air. One `ffmpeg` pass reads every needed threshold (a detector for rule 1, one for
the head, one per whole dB from −50 to −35) and the tail detector the loudness
selects is the one used. The head moves at most 1.5 s beyond where rule 1 would put
it; beyond that rule 1's edge is kept. Rule 2 kept rule 1's tail edge too when the
quiet tail began more than 1.5 s before it; rule 3 (the current one, `ruleVersion` 3)
cuts exactly 1.5 s before it instead (`clamped`). Everything from the tail's start on is
below the on-air floor, so the clamp removes only quiet and cannot clip an audible fade.
A tail that would reach the cue-in, or a clamp that would cross it, keeps rule 1's. The constants live in `ffmpeg-audio.analyzer.ts`; `PLAYOUT_TARGET_LUFS`
and `PLAYOUT_TRUE_PEAK_CEILING_DBTP` there repeat Palazzo's defaults and must follow
its configuration. `alcantara_media_analysis_cue_rule_total{edge,result}` counts,
per analysed song and edge, `applied` (the edge moved from rule 1's), `unchanged`,
`bounded` or `clamped`. Continuous audio gets no cue points.

**Re-analysing songs.** `POST /songs/reanalysis` (`song.manage`; MCP
`song_request_reanalysis`) takes 1 to 25 song ids and makes their finished
(`success` or `failed`) analyses due now, with a fresh retry budget (`attempts` 0). The job takes
them one at a time under the duty cycle above. A re-run never takes a good result
away: the row stays `success` with its cues and loudness while the run is claimed,
playout keeps using them, and a run that fails records only `error` (and retries
under the usual backoff); only a successful run replaces the result. (Until
2026-11-26 a claimed re-run was `pending` and a failed one stored nulls, and the
attempts of earlier runs counted, so a third re-analysis was `interrupted` without
running and erased the result.) A song that is on air is still refused: `409
on_air` (MCP `on_air`, listed per song in the dry run) for a song a program is
playing or has announced to Palazzo as the next song, checked again when the songs
are queued. None of the batch is queued then.
Nothing re-analyses the catalogue by itself: a new rule is rolled out in staged,
paced batches, and `ruleVersion` says which rule each song has. Reverting needs no
deploy: the request takes an optional `rule`: `C2` (the default and current rule, version 3),
`C` (version 2: a tail beyond the bound keeps rule 1's edge) or `previous` (the rule
before #235: version 1, the `base` detector alone). An older rule is stored on the row as
`requestedRuleVersion` (1 or 2), the next analysis of that song runs it, records that
`ruleVersion` and clears the request; a later request with the default rule clears an
unrun one. An unknown rule is refused `400` before
anything is queued. A stored success always
passes the bounds the Palazzo client enforces on a song command
(`validateSongSegue` and `validateSongLoudness`), with a missing cue checked as
the file's own edge; anything else is recorded as a failure.
Only the caller team's songs are queued (the station team over MCP; gaulatti/alcantara#122). Another team's song is
listed as skipped, like one that is not found, and where it is on air is not reported.

**States.** `pending` while a run holds the row (a ten minute lease), `success`
with the measurements, `failed` with no measurements and a bounded `error` code:
`timeout`, `unavailable`, `output-limit`, `probe-failed`, `decode-failed`,
`no-audio`, `silent`, `invalid-measurement`, `unsupported-source` (not an http
or https URL), `source-refused` (the URL carries a user name or password, does
not parse, its host is or resolves to a non-public address, it redirects, or
it answers with another content type or more than 200 MiB),
`source-unresolved` (its host did not resolve), `source-unavailable` (an error
status or a failed connection, retried) or `interrupted` (the last
run's lease ran out). Each source gets
at most three runs; a failure that can change is retried after 5 and then 30
minutes (`nextAttemptAt`), while `no-audio`, `silent`, `invalid-measurement`,
`unsupported-source` and `source-refused` are final at once. `attempts` counts runs for the
current source, and a new `sourceUrl` starts the count again. Runs are claimed
with an optimistic check on the row, so two backend instances never analyse the
same file. Re-running the job is idempotent: the same file produces the same
row.

**A restart in the middle of a run (#587).** A claim also stores `claimedAt`.
When a backend starts (not a deploy candidate), every row still claimed belongs
to a stopped process, because a deploy stops the old container before the new one
starts. It is handed back: due at once, with the attempt returned, and the first
run comes after `RESUME_DELAY_MS` (1 minute) instead of 5. This needs no
shutdown hook, so it covers a stop, a crash and a `kill -9` alike. A source is
handed back free at most `MAX_HAND_BACKS` (3) times (`interruptions`), after
which an interruption spends the attempt, so a file that takes the process down
cannot be retried for ever. A success or a new re-analysis request resets the
count. If the hand-back itself fails, the ten minute lease applies as before.

**Limits.** Each file has 180 seconds for the fetch, the probe and the
measurement together, and a tool that writes more than 4 MiB of output is
stopped. A remote source is fetched under the outbound-request policy
([outbound-requests.md](outbound-requests.md)): every address its host
resolves to must be public, the connection goes to the checked address, no
redirect is followed, the answer must be audio and at most 200 MiB (the upload
limit). The body is streamed into a private temporary file that both tools
read with `-protocol_whitelist file`, and it is removed after every run. The
managed media bucket and its CDN are public, so they pass. Neither the source
URL nor tool output is logged or stored; a failure logs
`media_analysis.failed` with the asset ID, result and code.

**Cost.** On the fixture used for the ticket (a 4 minute, 320 kbps stereo MP3
read from local disk, Apple M-series), one analysis takes about 1.5 s wall and
1.65 s CPU, with about 22 MB resident. With the duty cycle each track then
takes about 1.5 s plus the 5 s minimum wait, so a 5,000-track library takes
about 9 hours. If a production run takes 4 s including the download, each
track takes 4 s + 12 s and the backfill about 22 hours. Either way the job is
busy at most a quarter of the time.

**Metrics.** `alcantara_media_analyses_total{result}` and
`alcantara_media_analysis_duration_seconds{result}`, where `result` is
`success`, `retry` (failed, scheduled again) or `failure` (failed for good).
`alcantara_media_analysis_backlog_assets` (no labels) is the number of audio
assets still waiting at the last poll: unanalysed, stale, or due a retry. It
falls to zero when the backfill is done.
`alcantara_media_analysis_result_writes_total{outcome}` counts finished
analyses whose result write the database refused (see below): `retried` (held
for another run), `stored_after_retry`, `released` or `dropped`.
`alcantara_media_analysis_interrupted_runs_total{outcome}` counts the claims a
stopped process left, found at startup: `handed_back` or `attempt_spent`.

**A refused result write (#278).** The asset is claimed (attempt n, a ten
minute lease), analysed, and then the result is written. If that write fails on
a transient database error (a timeout, a dropped connection), the finished
measurement is kept in memory and the next runs store it before any other asset
is taken, so ffmpeg does not run again and the attempt is not spent twice. Each
retry is one duty-cycle run, at most `MAX_WRITE_RETRIES` (3) of them. If they
all fail, the claim is released with the attempts the asset had before the run
(the lost write is not an attempt) and a wait of the first retry backoff (5
minutes), so a database that keeps refusing the write does not starve the other
assets; if even the release fails, the lease runs out as it always did. A
warning with the cause class is logged at each step, never the message. A write
that fails for any other reason is logged as an error and not retried. The held
result is lost on a restart; the next start hands its claim back (#587).

**Stored length (#296).** The pass that measures the cue points also decodes the
file, so its length is stored as `MediaAssetAnalysis.durationSeconds` (null until
measured, and never a value that is not a positive number). The Audio tab and the
songs list read it, and the media list uses it for assets that have no song length.
Assets analysed before the column existed are filled in by the job itself, with no
bulk write and no script: after every asset that needs a first, repeated or retried
analysis (new uploads always go first), the candidate query also takes an analysed
asset (`status = 'success'`, no `durationSeconds`, no retry time), newest first, one at
a time at the same duty cycle (a wait of three times the run, 5 seconds to 10 minutes).
That run only stores the length: the row stays a success and keeps its cue points and
loudness whatever happens, so a file that can no longer be read costs an attempt and
nothing else. Each such row is tried at most `MAX_ATTEMPTS` times counting the attempts
it already has, and not again within 30 minutes of its last change (the attempt count
update is what keeps another instance from taking it at the same time). A row whose
length is stored is never selected again. Progress is
`alcantara_media_analysis_duration_backfill_assets` (no labels): the analysed assets
that still lack a length and can be measured now, at the last poll. It falls to zero
when the library is done.

**Rollback.** A forward fix. The job only writes `MediaAssetAnalysis`, which
playback reads only for programs with `segueMode` `on`.

`alcantara_media_assets_without_team` counts assets with no positive team, which a
team-scoped read would miss (gaulatti/alcantara#122). It must read `0` before the
radio's asset reads are scoped. The backend reads it at startup and every five
minutes; the series is absent, not zero, before the first read and while the last
read failed. A deploy candidate does not read it.

## Authorization and public rendering

The unified catalog filters each result through the existing per-capability
read permission. Standalone VIDEO clips use `media.read` and `media.manage`
for reads and management respectively. Managing labels on a capability-bearing
asset requires management permission for that asset's capability; one audio permission does not grant mutation rights to
all audio. Label creation and metadata changes require at least one existing
media-management permission.

Program output can resolve only a label's ordered, enabled image URLs through a
read-only public rendering endpoint, matching the prior public slideshow-group
contract. Administrative label and asset APIs remain authenticated.

## Deployment and rollback

Deployment may briefly restart Alcántara while migrations run. After restart,
the persisted radio playlist and playback behavior must be identical: no queue
reset, cursor loss, ordering change, skipped track, or altered Manual, Autoplay,
Shuffle, Loop, intro, or Palazzo behavior is acceptable.

Rollback is code-compatible during this phase because the previous application
ignores the additive tables and column. The pre-change logical database backup
is the database rollback boundary; no whole-instance snapshot is required.
Legacy tables can be contracted only in a later migration after production
telemetry and user-visible verification show all consumers use canonical IDs
and labels.
