# Guest calls: what runs, where, and how to look after it

The map of the calls stack. Details live in the pages linked from each section. Checked against the code and against
production on 2026-11-28.

## Not built

- **A composite or program mix of a call, and playback in the console.** Sources are recorded one file per track
  ([Recording](#recording)). The console's Program recording controls are a different thing: they drive Alana's
  recorder ([program-recording.md](program-recording.md)).
- **External sources through LiveKit Ingress** (RTMP, WHIP, HLS, SRT). The registry exists
  ([external-source-registry.md](external-source-registry.md)); the Ingress service is defined but not run
  ([infra/README.md](../infra/README.md)).

## Invitation slot reuse (#909)

The console's Invite and `webrtc_create_invitation` use the same invitation service. An expired link stays closed,
but its slot can be reused. Before creating a new invitation, the service clears the chosen slot from expired
invitations in that program, in the same database transaction as creation. Other programs and unexpired invitations
are unchanged. An occupied slot still refuses a new invitation; without a requested slot, the first free slot is used.

## Readiness for TAKE (#900)

A routes TAKE (`POST /program/:programId/routes/take`) puts a source on Program only when every source it names is ready. A refused TAKE answers 409 with each source's check, and changes nothing.

A source is **ready** when:

- `guest:<slot>`: the slot's guest is connected, admitted (not screening) and publishes at least one unmuted track.
- `external:<id>`: the source is linked to this program, not revoked, its lifecycle is `connected` or `degraded`, and its health is not `unavailable`.

A state that cannot be read counts as not ready, with the reason "state could not be read". Reasons name a condition, never an identifier.

A scene TAKE (`activate`, and the rundown) is gated the same way when the scene puts a guest slot or an external source on Program. A guest there also needs an unmuted video track. A scene with neither takes as before, and so does the scene already on air. A guest slot that names no valid slot is refused.

## Audio follows video (#904)

A source's `audioFollowsVideo` flag ties its audio to its picture. While it is on:

- Preview audio follows Preview video: turning Preview video on or off sets Preview audio to match.
- Program audio follows Program video: a TAKE puts the picture and its sound on Program together, and turning Program video off takes its sound off too.
- Turning the flag on brings both audio fields into line with their video fields, in one change and one version bump.
- Turning the flag off leaves the audio fields as they are.

The rule lives in the routes service, so the API, MCP and the operator row all get it. It does not apply to a scene TAKE, and it does not fade: the change is a hard cut.

## Chat

The studio and guests can write to each other during a production (gaulatti/alcantara#895). It is kept in the database,
so it is still there after a reload or a reconnect. The console shows it on `/calls`, the guest on their call page.

- **Everyone** is the program's general chat: the studio and every admitted guest. A guest sees what was said since
  they were admitted.
- **One-to-one:** each guest has a thread with the studio (the guest's tab is "Studio"). A guest still waiting to be
  admitted has this thread only.
- Guests appear by their invitation's name and the studio as "Studio"; no operator identity reaches a guest page.
- A message is one line of 1 to 500 characters, shown as plain text. A guest sends at most 20 a minute.
- Reading needs the calls read permission, writing the calls operate permission. A guest's routes are authorized by
  their call session alone, and what they see is decided from that session, never from the request.

Routes: `GET`/`POST /webrtc/chat` (studio), `POST /webrtc/session/chat` and `/webrtc/session/chat/send` (guest). A list
is the newest 100 messages the caller may see; the pages poll every 3 s. Against a backend without these routes the
pages show no chat. Metric: `alcantara_webrtc_chat_messages_total{author,thread,result}`, with `author`
`studio`/`guest`, `thread` `general`/`direct`, `result` `sent`/`rejected`. The private direction a studio sends from a
guest's strip is separate and unchanged. Not covered: attachments, editing or deleting, retention.

## Architecture

| Component | Production | Local (`docker compose up`) |
| --- | --- | --- |
| LiveKit server 1.13.4 (with Redis in production) | Helix, started by `infra/helix/livekit-up.sh` | `livekit` |
| LiveKit Egress: records call tracks to S3 ([Recording](#recording)) | Helix, started by `infra/helix/egress-up.sh` | `egress`, with `livekit-redis` |
| Backend (`/webrtc/*` routes, tokens, guest state) | cumulus | `backend` |
| Console (`/calls`), guest page (`/guest/:invitation`, or a custom link `/join/:slug`), return router (`/return-router/:programId`) | the frontend | `frontend` |
| Return runner: keeps a headless return router open for each program with guests | Helix, `alcantara-return-runner` | `return-runner` |
| Contribution worker: puts guests cued live and the host mic on the station's air | cumulus, `alcantara-contribution`, one program | `contribution` |
| Palazzo's live input, which the worker feeds | cumulus | `air-sink`, an RTMP receiver that only receives |

How a guest is admitted, hears the studio and reaches air:
[README: Six-guest WebRTC contribution](../README.md#six-guest-webrtc-contribution). The operator's steps:
[operator-calls-quickstart.md](operator-calls-quickstart.md).

### Custom call links

An invitation always has its private link, `/guest/<token>`: shown once, and only its SHA-256 is stored. The operator
can also give it a custom link, `/join/<slug>`, when creating it (**Custom link (optional)**) or later under
**Customize link** on `/calls`, where the whole address is shown with **Copy**. Both links open the same invitation.

- **What a slug may be:** 3 to 40 lowercase letters, digits and hyphens, starting with a letter or digit; capitals are
  stored lowercase. `new`, `api`, `admin`, `guest`, `join`, `calls`, `login`, `logout` and `webrtc` are refused.
- **One invitation per slug:** the column is unique (`GuestInvitation.slug`). Revoking or declining an invitation clears
  its slug at once; an expired invitation gives its slug up when another invitation asks for it. A replacement link
  (**Replace**) starts without one: a link that leaked would leak again.
- **Routes:** `PATCH /webrtc/invitations/:id/link` with `{ slug }` (`webrtc:operate`; null or empty removes it; 409
  when an open invitation holds it). The guest page sends `{ slug }` in place of `{ invitation }` to the public
  `POST /webrtc/join` and `POST /webrtc/join/failure`. The same checks apply: open, not expired, one session at a time,
  and the waiting room.
- **What protects it:** a slug can be guessed, so the link is not a secret. Someone who opens it waits in a room of
  their own until the operator admits them, and holds the invitation's one session while their page is open. Once the
  operator has admitted an invitation, whoever opens its link next goes straight into the call, off air (see the README
  on screening). Use **Remove** to send a caller back to waiting, **Revoke** to close the link, and keep the private
  link for a guest whose place nobody else should be able to take.

The desktop pilot can publish a program feed (`desktop-program-feed-<programId>`) for guests to see. That has been
checked on a local stack; it has not yet been confirmed against production (gaulatti/alcantara#354). With no program
feed in the room, a guest's return carries the program's own audio from the radio engine, the other guests and the
studio's talkback.

## Recording

The operator starts and stops it per program (gaulatti/alcantara#897):
`POST /webrtc/rooms/:programId/recording/start` and `/stop` (`webrtc:operate`), and `GET` on
`/webrtc/rooms/:programId/recording` (`webrtc:read`) for the latest recording and its files.

- **Recorded:** every track of admitted guests, the host mic, the desktop program feed and external sources run
  through LiveKit Ingress. **Not recorded:** guests
  in screening, the operator's talkback, return routers and renderers.
- One LiveKit Track Egress per track, with no transcoding: audio `.ogg`, video `.webm` (VP8) or `.mp4` (H.264), each
  with Egress's `.json` manifest. Keys:
  `calls/<programId>/<UTC start>-<recordingId>/<participant>/<source>-<trackId>-<attempt>`.
- The backend checks every 5 seconds, so a source that joins late is recorded. A file whose egress fails, or leaves
  the room while still called active (a killed Egress never reports its end), is marked `failed` and the track gets a
  new file, up to 5 per track. An egress that refuses to start is retried until it does. What a killed Egress had not
  uploaded is lost.
- Start is refused (503) when Egress cannot be asked. A recording whose room has had no source for 10 minutes stops
  by itself.
- Over MCP: `webrtc_call_recording_status`, `_start` and `_stop` ([mcp-capabilities.md](mcp-capabilities.md)).
- Storage: a private bucket, moved to Glacier Instant Retrieval after 30 days and deleted after 90
  ([infra/aws/README.md](../infra/aws/README.md)). Running Egress: [infra/README.md](../infra/README.md).

## Routing

A source's Preview and Program route lives outside scenes ([#899](https://github.com/gaulatti/alcantara/issues/899)).

- **A source** is a guest by its slot (`guest:2`) or an external source by its id (`external:<id>`), never a LiveKit
  identity. So a route survives a guest leaving and rejoining, or a new invitation in the same slot.
- **A route** has `previewVideo`, `previewAudio`, `programVideo`, `programAudio` and `audioFollowsVideo`.
  - Preview is set freely.
  - Program is turned on only by the routes TAKE, which copies each source's Preview fields into its Program ones.
  - Program is turned off directly ("Off Program").
- **A source with no route keeps its behaviour from before routing.** A guest in a scene slot shows on the output, and
  the returns are unchanged. Once it has a route, the route decides.
- **What a route does today:**
  - on the Program output, a slotted guest whose route has its Program picture off is hidden in place (kept warm, so
    a TAKE shows it at once);
  - the Preview monitor is not routed;
  - on the radio, a guest whose slot has a route is on air while its Program audio is on, cued or not; a guest with
    no route is on air by its cue, as before ([#903](https://github.com/gaulatti/alcantara/issues/903)). The on-air
    list (`GET /webrtc/on-air` and its stream) applies the rule, so the contribution worker and the dead-air watchdog
    follow it, and a routes change sends the list again within moments;
  - with `audioFollowsVideo` on, a source's sound moves with its picture, on Preview and on Program, as "Audio follows
    video" above says ([#904](https://github.com/gaulatti/alcantara/issues/904)); with it off, the two are routed
    apart. `e2e/afv-proof.mjs` hears it on `bus:program`.
  - A source still needs a slot in the active scene to appear: routing does not place it.
- **API** (`program.operate` to change, `program.read` to read; program-scoped like `stage`):
  - `GET /program/:programId/routes` lists every known source (its guest slots and external sources), its connection
    (`connected`, `reconnecting`, `offline` or `unknown`) and its route or `null`.
  - `PATCH /program/:programId/routes/:sourceKey`, body `{ version, …fields }`, sets Preview and AFV, or turns Program
    off. A Program field set to `true` there is a 400.
  - `POST /program/:programId/routes/take`, body `{ version, sourceKeys? }`, takes the listed sources, or every
    source with a Preview field on.
  - Every change names the routes `version` it starts from. A stale one is a 409 with the current routes, so two
    operators never overwrite each other.
- **The TAKE gate:** before a TAKE, the gate bound to `TAKE_GATE` (in `backend/src/routes/take-gate.module.ts`) answers
  for each source. One source not ready refuses the whole TAKE (409, with the answers) and nothing changes. What
  ready means is in "Readiness for TAKE" above ([#900](https://github.com/gaulatti/alcantara/issues/900)).
- **Realtime:** every change emits `routes_changed` (`{ programId, version, routes }`) on the program's streams. The
  public stream carries the Program fields only. `POST /webrtc/renderer-state` carries `programRoutes` for renderers:
  each routed source's Program video and audio, and its Preview audio for the return router's Preview bus.
- **Stereo pan** ([#902](https://github.com/gaulatti/alcantara/issues/902)): each guest and external source has a
  position from -1 (left) to 1 (right), kept by `guest:<slot>` or `external:<id>`; none stored is centred, and a value
  outside the range is refused. The operator's solo monitor and the Program output page play it there. The page reads
  `pans` from `POST /webrtc/renderer-state` and follows `pans_changed` on the program's streams; a centred source
  plays exactly as before, and a panned one goes through Web Audio (it stays centred if the browser will not run it).
  A page opened with `?renderer=1` plays no guest sound, so no guest pan. Radio air stays mono: the contribution
  worker does not read pans, and neither do the return router's buses.
- **On `/calls`:** the Routes panel lists each source with Preview video and audio, its Program state, Off Program,
  AFV and TAKE routes. The scene TAKE is separate, and the two never change each other.
- **Audio buses** ([#903](https://github.com/gaulatti/alcantara/issues/903)): the return router publishes two more
  tracks per program, `bus:program` and `bus:preview`, the mix of every source its route puts on that bus, at the
  source's own gain and mute (the same fields as the returns).
  - A routed source is on a bus by its `programAudio` or `previewAudio`. A guest with no route is on Program while
    cued live and never on Preview, as before routing; an external source with no route is on neither.
  - Talkback, the host microphone and the program feeds are never on a bus, and no guest's return carries a bus, so
    mix-minus is unchanged.
  - The router reads a `routes_changed` from the program's public stream at once, so a TAKE is heard within about a
    second (about 0.5 s measured locally); its 3 s poll still applies.
  - The Routes panel's **Monitor** (Off, Program, Preview or Both) plays the chosen buses in the operator's browser.
    It joins the call room receive-only, with the operator token, and only while a bus is chosen. It takes the
    buses from the program's router: `return-router-<programId>`, else the newest page opened by hand.
  - The output page's guest sound follows the source's Program audio, apart from its picture.
  - The router's levels line adds `busprogram=` and `buspreview=`, each bus's peak (`none` before it is published).
- **Metrics:**
  - `alcantara_routes_changes_total{action}`, where action is `preview`, `program_off`, `take` or `take_refused`;
  - `alcantara_routes_take_gate_total{result}`, the gate's answer per source: `ready`, `not_ready` or `unchecked`.
  - `alcantara_audio_bus_sources{bus}`, a gauge of the routed sources on each bus across all programs: `program`
    (Program audio on) or `preview` (Preview audio on). It is recounted on every routes change and at start; an
    unrouted guest cued live is on air too and is counted by `alcantara_webrtc_on_air_guests`.

## Put on air

Each guest card on a television show has one control, **Put on air**. One click puts that guest on Program, full frame;
**Take off air** removes them. No scene or layout has to be built first.

Up to six guests go on together, and in ModoItaliano they always fill the picture: two or three stand side by side,
four are 2 x 2, five are two over three, six are 3 x 2. Take off air on any card removes that guest alone and the others
close up. **Feature** (on the On screen panel) gives one guest the left half at full height when three or five are on, the
others stacked beside them; with any other count everyone is the same size and the mark is kept for when it applies. It
ends when that guest leaves. It is stored in the built-in scene as `featuredSlot`. FifthBell's package has no featured
layout, so its desk does not offer it.

**A guest's screen.** An admitted guest on a computer has **Share screen**. Everyone in the call sees the share at once, on their
own page, under the main picture: picture only, with **Not on air** or **On air** on it (the sharer sees the same mark),
and while one caller shares the others' **Share screen** reads "… is sharing". The mark comes from `screen: {slot, track}`
in the guest's heartbeat and `POST /webrtc/session/on-air` answers, compared with the share's track. Viewers do not see
it yet: the share appears on the On screen panel, and in the Director's **Callers** panel, with the same mark, Preview
and Put on air, and is not on air until it is put there. On air it is shown whole on the left three quarters, with
every guest in a column beside it; Feature waits while it is on. **Sound** adds the shared computer's sound to Program and
to the other guests' returns, and is off by default. The built-in scene stores the share as `screen: {slot, track, sound}`:
the track is that one share, so when the guest stops, the picture goes back to the guests alone and their next share waits
to be put on. A guest whose connection fully drops shares again as a new one. One screen is on at a time. FifthBell's desk
and guests do not offer it. A public output does not carry the shared screen.
Start with one and add, or take them off one by one down to one alone. Every change is animated (the guest who joins
fades in, the one who leaves fades out, the others glide to their places) and nobody who stays is reconnected. The
layout and its motion belong to the brand package (`WebrtcGuestsTogether` in Giorgia and in Brokaw).

- Underneath is an ordinary scene per show and slot (`Guest N full frame (<show>)`, layout `Guest full frame (built in)`),
  created and assigned to the show the first time, then taken with the same TAKE and readiness gate as any scene: the
  guest must be connected and sending video.
- Taking them off returns to the scene that was on before (however the guest scene was taken), or goes off air if
  nothing was on. It never cuts to black on a failure: if that scene is gone or not ready, or Program changed while you
  pressed, Program is left as it is and the card says why. A guest who joins must pass the same gate (connected, sending
  video) or is not added; the return point stays the scene that was on before the first guest. The last guest taken
  off returns there.
- If a route held the guest's picture off Program, Put on air turns it on, and Take off air puts the route back as it
  was. Audio moves with it only where that route has audio-follows-video on; otherwise audio routing is unchanged.
- A guest carried by a scene you composed is shown as on air; take another scene to remove them. A composed scene
  shows several guests together when its WebRTC Guest Slot component ticks them ("Show several guests together"):
  stored as `slotNumbers`, in order, with `slotNumber` still the first. Each is a source of the scene, so each must be
  ready for it to take.
- Radio is not affected: a radio show has no such control and cues guests live as before.
- Metric: `alcantara_guest_on_air_total{action,result}`, where action is `put_on` or `take_off` and result is `success`,
  `refused` or `failed`.

## Public output

A program with a registered template has a public output: `POST /webrtc/public-output-token` `{ "programId" }`, with no
credential, answers a five-minute token that can only watch the room `public-output-<programId>`
(`serverUrl`, `token`, `roomName`, `expiresInSeconds`). It cannot publish or send data, it is hidden, and it never
names the program room, which also carries off-air guests and talkback. 404 without a template, 429 over 30 tokens a
minute per program, 503 without LiveKit; the room holds at most 24. Counted in
`alcantara_webrtc_public_token_total{result}`. The server-run return router fills it: it asks
`POST /webrtc/public-output-state` (renderer key) what is on Program, joins with `renderer-token` role
`public-output` (publish only), and publishes those tracks as `guest-slot-<n>`. A guest is on Program only when the
scene on air (never Preview) draws their slot, the program is not faded to black, they are cued live, and their Program
route and the studio's mute allow the track. An external source is on Program when its own Program route is (Preview
never counts); it is published as `source-<id>`, and the runner opens a router for a public output with such a source
even with no guest on a call.

## Local development

`docker compose up --build` starts everything in the table above with fixed local-only credentials; see
[README: Local and production operations](../README.md#local-and-production-operations) and
[e2e/README.md](../e2e/README.md) for the scripted calls. The two workers use host networking: Linux and Colima need
nothing, Docker Desktop needs host networking turned on. The contribution worker serves one program,
`radio-demo.fm` unless `CONTRIBUTION_PROGRAM_ID` says otherwise. No local radio engine serves program audio, so the
local return has no program bed.

## Configuration

Production reads the LiveKit group from the runtime secret `broadcast/production/config`: `livekitWsUrl`,
`livekitApiKey`, `livekitApiSecret` and `webrtcSessionSecret`, all present or all absent. Optional: the renderer keys
(`webrtcRendererKey`, `webrtcFleetKey`, `webrtcProgramKeys`, see [renderer-keys.md](renderer-keys.md)) and
`livekitTurnTlsDomain`. With the group absent or invalid the backend still starts, with calls off. Compose sets the
matching variables itself.

## Networking

- `livekit.alcantara.gaulatti.com`, 443: signalling and the LiveKit API, through nginx on Helix.
- `7882/udp`: media. `7881/tcp`: media over TCP. `3478/udp`: TURN.
- `turn.alcantara.gaulatti.com`, 443: TURN over TLS, for networks that allow only 443. It is live.

[infra/README.md](../infra/README.md) has the port table and the one-time host setup.

## Observability

- On `/calls`: the connection state, an amber line when part of the chain is down, and per guest the path of their
  call or why their last join failed.
- `GET /webrtc/health?programId=…` (operator), and the MCP tool `webrtc_health`: the return runner, the contribution
  worker and LiveKit.
- Metrics: `alcantara_webrtc_*` and `alcantara_routes_*` (see Routing) on the backend's private `/metrics`; `alcantara_contribution_*` on the worker
  (`:8091`, internal); `return_runner_*` on the runner (`:8090`, inside its container). Their meaning is in the
  [README](../README.md#call-telemetry) and [infra/README.md](../infra/README.md).
- Logs: `docker logs alcantara-return-runner` (Helix), `docker logs alcantara-contribution` (cumulus),
  `docker logs alcantara-livekit` and `docker logs alcantara-livekit-egress` (Helix).
- [production-status.md](production-status.md): one read-only command for the calls claims.

## Deployment

The backend and the frontend deploy from `main` through their workflows. The others do not: LiveKit, Egress
(`infra/helix/egress-up.sh`), the return runner and the contribution worker are started or updated by hand with `infra/helix/livekit-up.sh`,
`infra/helix/return-runner-up.sh` and `infra/cumulus/contribution-up.sh` ([infra/README.md](../infra/README.md)).
Restarting LiveKit drops calls in progress.

## Rollback

There is none for calls: fix forward and redeploy the part that is wrong. Stopping the contribution worker removes
only the live input (music and filler carry on); stopping the return runner takes the guests' returns away. The one
exception is the nginx change for TURN over TLS, whose script restores the previous configuration by itself if it
fails ([infra/README.md](../infra/README.md#turn-over-tls-on-443)).

## Troubleshooting

| What you see | Look at |
| --- | --- |
| `/calls` says **Guest calls need LiveKit** | The LiveKit group is missing or invalid in the secret; the backend log names the fields. |
| Amber line: guests can't reach air | The contribution worker: its container and log on cumulus. Palazzo must be listening on its live input. |
| A guest hears nothing | The return runner on Helix: its log shows each router page's own lines. |
| A guest cannot join from their network | Their row on `/calls` says why. A network allowing only 443 needs TURN over TLS to be answering; otherwise ask them to change network. |
| Local: the first guest page load times out on a fresh stack | The dev server is still optimising dependencies; load again. |
| Local: a real Chrome asks to access the local network | Allow it; LiveKit is on localhost. |
| Local: the return router logs `ticket_502` | Expected: no local radio engine serves program audio. |
