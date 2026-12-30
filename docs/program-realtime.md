# Program realtime delivery

Every `GET /program/{programId}/events` SSE connection is an independent
subscriber. The backend subscribes it to live program events before reading
state, sends a complete `program_state_snapshot`, and then flushes any events
that arrived while the snapshot was loading. This ordering prevents a newly
loaded renderer from missing a transition between its initial read and live
subscription.

The `/program/{programId}` renderer and its backend reads are public. The
frontend authentication interceptor must leave every backend request from that
document untouched; authorization remains required for Control and all Program
mutations. This keeps unattended broadcast renderers independent of an operator
login session without weakening protected API boundaries.

## The console's control routes

The signed-in console has its own state and stream, behind sign-in with `program.read` and scoped to the caller's
team like every program route:

- `GET /program/{programId}/control/state`: the program's whole state.
- `GET /program/{programId}/control/audio-bus`: the program's whole audio bus (rotation, queue and mixer).
- `GET /program/{programId}/control/events` (SSE): the whole snapshot, then every signal, never projected to a
  template's contract, with a `heartbeat` every 15 s. A browser `EventSource` cannot send the `Authorization` header,
  so the console reads it with a fetch-based stream reader that sends its bearer token.

Creating or deleting a flight sequence sends a `flight_update` with `sequencesChanged: true`; an open rundown, operator
cues or timed blocks, reads its list again on it. A timed block with unsaved events is kept as it is.

The public `/program/{programId}/state`, `/program/{programId}/events` and `/program/{programId}/audio-bus` are the
renderer's, and send only what the on-air pages read (`backend/src/program/public-projection.ts`). A templated program
keeps its template's versioned projection instead. For a program with no template manifest:

- **State** (`GET /state`, the stream's `program_state_snapshot`, and the `state` of every live event such as
  `fade_to_black`, `program_look`, `scene_change` and `program_*_changed`): `activeSceneId`, `version`, `fadeToBlack`,
  `look` (the show-wide clock options `showWorldClocks`, `showLogo` and `showPlaybackProgress`, each a boolean when set
  for the whole show and left out when per scene; `null` when none is set), `stingers` (each
  `{ stingerId, stinger: { name, videoUrl, cutPointMs } }`), and `activeScene` and `stagedScene`, each with `id`,
  `layout.componentType`, `chyronText` and its whole `metadata`. The scene list, media groups, flights and every other
  field stay on the control routes.
- **`scene_staged`**: its `scene` is cut to the same scene fields.
- **Audio bus** (`GET /audio-bus`, and the `settings` of `audio_bus_update`): `mixerSettings`, `sequenceVersion`,
  `shuffleKeepsRows` and `songSequence`. The song queue stays on the control routes, and `song_queue_update` drops it too.
- **Song sequence**: its structure is kept (`mode`, `items`, `activeItemId`, `intervalMs`, `loop`, `startedAt`,
  `shuffleOrder`, `endedAt`, `cuedItemId`; each item's `id` and `kind`; a nested item's `label` and `sequence`). Each
  leaf is cut to `id`, `kind`, `audioUrl`, `title`, `artist`, `durationMs`, `coverUrl`, `earoneSongId`, `earoneRank` and
  `earoneSpins`.

The console reads the control routes.

### The public contract, version 1 (gaulatti/alcantara#25)

The public state, stream and audio bus above are the renderer's contract, `contractVersion` 1
(`PUBLIC_PROGRAM_CONTRACT_VERSION` in `backend/src/program/public-projection.ts`). A templated program keeps its own
`schemaVersion` instead, and its stream carries no `contractVersion`.

- **Version.** The stream's `program_state_snapshot` carries `contractVersion: 1`. A change that removes or renames a
  field a renderer reads raises it; adding a field does not.
- **What it never carries.** No public event carries who acted on a change: `actorPrincipalId`, `actorVia` and
  `actorClient` are dropped from every event, and the control stream keeps them. No public route or event carries a
  renderer key, a credential, a secret, the scene list, the song queue or any other control field.
- **No commands.** Every public program route is a read (`GET` or the stream). The only exceptions are the renderer
  page's own reports, `POST /program/{programId}/audio-meter` and `POST /program/{programId}/countdown/complete`. Each
  is checked by the renderer write guard, which takes an operator's sign-in or the program's renderer key, not by the
  sign-in guard. `program.public-bounds.http.spec.ts` holds the public surface to that list.
- **Heartbeat.** The public stream of a program with no template sends
  `{ "type": "heartbeat", "programId", "sentAt" }` every 15 s, so a renderer can tell a quiet stream from a dead one.
  It carries no `version`, so a renderer's version watermark never moves on it, and a renderer that does not read it
  ignores it. A templated program sends one only when its manifest declares the `heartbeat` signal. The control stream
  sends one every 15 s.
- **Reconnect and reconciliation.** Every connection is a new subscriber: it is subscribed to live events first, then
  sent a complete `program_state_snapshot`, then the events that arrived meanwhile. Nothing is replayed between
  connections. Events carry no SSE `id`, and `Last-Event-ID` is not read, so a renderer that reconnects recovers from
  the snapshot that opens the new stream. A renderer keeps showing its last good state while the stream is down,
  reconnects (a browser `EventSource` does so on its own), and applies the new snapshot. After a backend restart it
  also forgets the versions it saw, as described below.
- **Origins.** The browser-facing routes answer the API's CORS policy (`backend/src/cors.ts`):
  - Alcántara's own origins operate every program: the console's web domains (`ALCANTARA_OWN_ORIGINS`,
    comma-separated, or by default `https://alcantara.gaulatti.com`, `https://alcantara.dev`, `https://alcantara.gt`),
    plus, always, the desktop app (`tauri://localhost`, `http://tauri.localhost`) and the API's own origin. No value
    of the setting can lock the pilot out.
  - `ALLOWED_ORIGINS` and the approved template origins are allowed on every program except `fifthbell`.
  - The Fifth Bell origins `https://fifthbell.com` and `https://cdn.fifthbell.com` may only read `fifthbell`'s own
    routes (GET and HEAD on `/program/fifthbell/...`) and request the public output token. They can't write, reach
    another program, or call any other route.
  - Outside production a page served from this machine is also allowed. The opaque `null` origin is never allowed.

Control treats SSE as the authoritative channel and keeps it connected whenever
the console is open. The console does not attempt WebSocket during the initial
SSE handshake. The authenticated control WebSocket connects only after SSE
reports a failure, and the five-second HTTP snapshot loop runs only while both
realtime channels are unavailable. Control may consume an initial
`program_state_snapshot` from either realtime transport during a handoff. The
SSE snapshot must hydrate the scene strip and active/staged monitors, not merely
advance the shared state-version watermark; otherwise an SSE-first startup can
discard an equal-version fallback snapshot and leave the console empty.

Meter, playback, scene, audio-bus, and persisted `song_queue_update` events
share that SSE stream. Play Next queue updates use the audio-bus version
watermark, so an HTTP mutation response and its matching realtime event are
idempotent. Palazzo's
default 10 Hz level samples therefore reach the console continuously instead of
waiting for the HTTP fallback interval. Topic-specific version watermarks make
the brief SSE/WebSocket handoff idempotent.

The SSE response sets `X-Accel-Buffering: no` so nginx forwards events without
buffering. Program renderers also reconcile the public state, audio-bus,
broadcast-settings, scene-instant, and stinger snapshots immediately and every
five seconds, including while the document is hidden. Polling is reconciliation
for an open renderer, not exclusive ownership or a replacement for SSE.

Generic slideshow scenes eagerly preload every media-group image and advance
only among frames that have finished loading. This is required for offscreen
broadcast renderers, which may indefinitely defer opacity-hidden lazy images.

The private Prometheus endpoint exposes:

- `alcantara_program_sse_connections`: currently open program SSE subscribers.
- `alcantara_program_sse_snapshots_total{result}`: initial snapshot outcomes;
  `result` is bounded to `success`, `failure`, or `unknown`.
- `alcantara_program_playing_track_cover_lookups_total{result}`: song-record
  cover lookups for a confirmed playing track (gaulatti/alcantara#179), one per
  accepted start that carries an audio URL. `result` is exactly one of:
  - `included`: the stored cover is a public https URL and rides `playingTrack.coverUrl`;
  - `absent`: no song record matches, or the record stores no cover;
  - `rejected`: a stored value was refused, for example http, malformed, a non-public address or a bare hostname;
  - `error`: the database lookup failed.

  All four series are exposed at zero from the first scrape. A rising `error`
  rate means covers are being dropped because the database read fails, and
  `rejected` points at catalogue entries with an unusable cover URL.

## Staged video streams are warm before a take (#357)

A staged scene that includes a `video-stream` is rendered on the program page
ahead of time, hidden (opacity 0, `aria-hidden`) and muted, so its stream is
already playing when it goes on air.

The on-air scene and the warm staged scene are sibling layers under one parent,
keyed by scene id and kept in id order.
- **A take swaps them:** the staged scene goes on air, and the one it replaces
  becomes staged.
- **The promoted scene keeps its mounted tree:** only its opacity, stacking and
  stream gain change. Its HLS player is not created again, and no playing
  element moves in the page.
- **The replaced scene stays mounted,** hidden and muted, if it has a stream, so
  the cut back is warm too.

A staged scene without a stream is not rendered ahead of time. The page renders
at most these two scenes.

Measured on the local stack, with a stream whose every response took 800 ms (as
a remote CDN might), cutting to the staged stream scene:
- the first stream frame arrived 1,099 ms after the cut before this change;
- with this change it arrived 37 ms after the cut, with no black frame in between.

## Reconnecting after a backend restart

Events sent while a stream was down are not sent again, and the backend counts update versions in memory, so a restarted one counts from zero (gaulatti/alcantara#873). A page therefore reads state again when its stream or socket reconnects:

- The console forgets the versions it saw and fetches the program state, audio bus, meter, playback and scene clip.
- The program output page forgets the versions it saw; its socket snapshots and five-second polls then apply. Without this it ignored every update from a restarted backend until the new counter passed the old one.
- The operator-cue rundown fetches its sequences, what is running and the scenes.

A new stream consumer must do the same.
