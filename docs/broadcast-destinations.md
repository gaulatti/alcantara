# Versioned broadcast destinations

Alcantara owns the operator-visible catalog and the decision about which public
destinations receive each television broadcast. It stores opaque IDs, display
metadata, and exact AWS Secrets Manager references. It does not store the stream
key or publish URL held by those references, and the television playout path
(Alana, Croccante) never receives them from Alcantara. The one exception is the
operator-facing ingest route below, which reads a key for the desktop studio and
returns it to a signed-in operator without keeping it.

## The operator page

The **TV destinations** page (Live → TV destinations) lists the catalog first.
Those are the destinations the desktop studio's **Go live** streams to:
Alcántara stores each key and hands it only to the signed-in desktop studio,
through the ingest route. Each row has Rename, Key, Test and **Retire**. Retire
is neutral until the first press arms it; the second press, within three seconds,
retires. A retired row keeps only Restore (and its order arrows).

Below the catalog the inactive sections are one-line closed rows: **Server
playout** (v2, not in use, so Confirm Start doesn't put the desktop studio on
air), **Executor** (its state in words), and one row per filler leg. **Confirmed
destinations** always shows its count and the three commands, **Reload while
stopped**, **Confirm Start** and **Confirm Stop**; open the row to choose the
destinations. A user without `broadcast.operate` sees the commands disabled.

## Ownership and command flow

1. A user with `broadcast.manage` creates, edits, retires, restores, or reorders
   catalog entries. A catalog update changes only future immutable selections.
2. A user with `broadcast.operate` selects 1-20 current destinations and
   deliberately confirms Start. Alcantara snapshots the display metadata and
   exact secret references into a new immutable selection version and audit
   command.
3. While Alana is stopped, Alcantara sends that exact selection to Alana's
   authenticated destination-reload endpoint. Alcantara then sends Start to
   Alana with the same version, opaque IDs, and references.
4. Alana prepares its television pipeline and forwards the selection to
   Croccante. Croccante alone resolves the references and supervises the public
   relay processes.
5. Alcantara reports Running only when Alana returns Running and acknowledges
   the exact selection version, SHA-256 hash, count, and ordered opaque IDs.

Alcantara never calls Croccante. A `both` program sends destination selection
only through the Alana television leg; this feature does not issue or change a
radio command.

## Permissions and redaction

The backend independently enforces the three Pompeii-owned decisions:

- `broadcast.view` reads bounded lifecycle, readiness, and relay state plus the
  safe catalog fields: opaque ID, display name, order, and retirement state.
- `broadcast.operate` reloads a stopped selection and issues confirmed
  destination-carrying Start/Stop commands.
- `broadcast.manage` reads and changes the Secrets Manager references in the
  catalog. This grant does not imply permission to operate a broadcast.

Only the management endpoint returns secret identifiers and pinned version
IDs. View and operation responses, downstream state, logs, and Prometheus
labels omit references, URLs, stream keys, provider payloads, and user IDs.

## Adding a destination by service and key

An operator with `broadcast.manage` adds a destination by choosing a service, giving a
name and entering the stream key; they never type a Secrets Manager name or version
(gaulatti/alcantara#376).

- `POST /broadcast/destinations` with
  `{service: "youtube" | "twitch" | "kick" | "facebook" | "tiktok" | "custom", name, ingestUrl?, streamKey}`.
  YouTube, Twitch and Facebook have a fixed address (`rtmps://a.rtmps.youtube.com:443/live2`,
  `rtmps://ingest.global-contribute.live-video.net:443/app`,
  `rtmps://live-api-s.facebook.com:443/rtmp`), and sending `ingestUrl` for them is refused.
  Kick shows one Stream URL per account in its dashboard, without the application: it is pasted
  once and `/app` is added when missing.
  TikTok gives each stream its own server URL and key, so both are pasted (and replaced for the
  next stream, in the Key dialog); a custom service
  needs an `rtmp://` or `rtmps://` address with a host and an application path. The name is
  unique within the team (case-insensitive); the id is its slug, made unique with a numeric
  suffix. The backend creates one secret per destination named
  `alcantara/destinations/<team>/<id>` holding the payload the ingest route and Croccante
  read, pins the version Secrets Manager returns, stamps the caller's team and records who
  added it. If the row cannot be saved the secret it just created is deleted.
- `PUT /broadcast/destinations/:destinationId/key` with `{streamKey, ingestUrl?}` writes a new version of
  that secret and re-pins it. `ingestUrl` replaces the address of a Kick, TikTok or custom destination
  (refused for a service with a fixed address; without it the saved address stays). Every program that
  streams to the destination then takes the new address and reconnects that one output (as its
  Reconnect does), so the new key is on air within one reconcile, about 15 seconds; the answer lists
  those programs as `appliedTo`. A destination whose reference was typed by hand names its
  `service` (and `ingestUrl`) once, and its key moves under a secret this backend owns. The
  pinned version means a failed write leaves the running destinations untouched.
- `PUT /broadcast/destinations/:destinationId` renames (`{displayName}`); the secret and key
  are not touched.
- The catalog (`GET /broadcast/destinations/catalog`) adds `service`, `ingestUrl`, `keyLast4`
  (the last four characters of a key of 8 or more, never more) and `keySetAt`. The key is
  shown nowhere after it is saved except by the ingest route. None of these routes is an MCP
  capability (they carry a credential); MCP can rename, retire, restore, reorder, read and test (see below).
- Audit: a `BroadcastDestinationKeyChange` row (team, destination, subject, `created` or
  `replaced`, time) is written in the same transaction as the change; never the key.
  Metrics: `alcantara_broadcast_destination_operations_total{action="create"|"replace_key"}`.
- Retire and restore (#384): retiring a destination whose secret this backend wrote (a `service`
  and a secret under `alcantara/destinations/`) retires the row first, then schedules the secret
  for deletion with a 30-day recovery window. If that call fails the retire stands, the secret
  stays as before, and a warning is logged. Restoring cancels the scheduled deletion first; if
  that fails the restore is refused (503) and the destination stays retired, so a selectable
  destination never points at a secret about to be deleted. A destination retired for more than
  30 days cannot be restored (its secret is gone): add it again. A hand-typed secret reference
  is never scheduled for deletion. Metrics:
  `alcantara_broadcast_destination_operations_total{action="retire_secret"|"restore_secret",result="succeeded"|"failed"}`.
- IAM: the backend role needs `secretsmanager:CreateSecret`, `PutSecretValue`, `GetSecretValue`,
  `DeleteSecret` and `RestoreSecret` on `arn:aws:secretsmanager:*:*:secret:alcantara/destinations/*`
  only. Without `RestoreSecret` every restore of a destination added from the form is refused.

## Streaming a program to a destination

A saved destination is sent nothing until a program is switched to it. The Programs page shows
**Also stream to** under each television program's Broadcast checkbox, with one checkbox per
saved destination of the caller's team (not retired, and added by service and key).

- `GET /program/:programId/stream-targets` (`program.read`) returns
  `{programId, targets: [{id, displayName, service, enabled}]}`; never a key or a secret reference.
- `PUT /program/:programId/stream-targets/:destinationId` with `{enabled}` (`program.manage`) adds
  the destination to, or removes it from, the `externalTargets` of the program's media chain: its
  id, its ingest address and a reference to its secret (field `streamKey`). Nothing else in the
  chain changes. MCP: `program_list_stream_targets` and `program_set_stream_target`.
- While the program broadcasts (Broadcast on and a scene on air), the reconciler puts each
  external target in the DISTRIBUTE order within about 15 seconds. Croccante reads the key from
  Secrets Manager itself and relays the same feed Copacabana gets. Any number of destinations (up to
  20 outputs per program, Copacabana included) run side by side, each on its own connection: switching
  one on or off, or reconnecting it, leaves the others and Copacabana untouched (croccante `9ec757d`).
- The reference names the secret, not a version. Replacing a key reconnects that output of every
  program streaming to it, so Croccante reads the new key at once.
- IAM: Croccante runs on Helix as `onprem-server-user`, which macondo grants `GetSecretValue`
  and `DescribeSecret` on `alcantara/destinations/*` (`lib/iam/on-premises.ts`).
- The picture is the program's 16:9 feed. TikTok accepts it but shows it letterboxed; a
  vertical render is not built.

## Testing a saved destination

The **Test** button (`POST /broadcast/destinations/:id/test`, `broadcast.manage`, gaulatti/alcantara#384) asks the
ingest whether it takes the saved address and key. The backend reads the pinned key as the desktop studio does (so an
ingest-access audit row is written), checks that the host resolves only to public addresses, and makes an RTMP
handshake over TCP or TLS: connect, create a stream, publish. No audio or video is sent; the connection is closed as
soon as the server answers. The answer is `accepted`, `refused` (with the server's words, key removed) or
`unreachable`; it never carries the key, and nothing is logged. One test per destination per 15 seconds (429
otherwise); retired destinations are refused (409). Counted as
`alcantara_broadcast_destination_operations_total{action="test",result="succeeded"|"failed"}`. Over MCP it is
`destination_test_destination` (`broadcast.manage`, confirmed like the other tier A actions): the same service, so the
same audit row, the same 15 seconds shared with the button (`rate_limited`), and an answer without the key. A server
may accept a publish and still reject the stream once media
arrives; the button proves the address and key are accepted, not that a broadcast will be good.

## Ingest credential for the desktop studio

The desktop studio publishes straight from the operator's Mac and needs one
destination's ingest address and key at Go live (gaulatti/carmencita#4).

`POST /broadcast/destinations/{destinationId}/ingest` (no body) requires
`broadcast.manage`, the same grant that already reads the catalog's Secrets
Manager references. It reads the exact secret version the catalog pins and
answers `200` with `Cache-Control: no-store`:

```json
{ "destinationId": "youtube", "displayName": "YouTube", "ingestUrl": "rtmps://a.rtmps.youtube.com:443/live2", "streamKey": "..." }
```

`ingestUrl` is `scheme://host[:port]/application`, never the key. The secret
payload has the same shape Croccante reads (`scheme`, `host`, optional `port`,
`application`, `streamKey`); anything else is refused.

| Status | Meaning |
|---|---|
| 400 | malformed destination ID |
| 401 | no valid session |
| 403 | signed in without `broadcast.manage` |
| 404 | unknown destination |
| 409 | the destination is retired |
| 503 | the secret could not be read or was invalid, or the audit row could not be written; nothing is returned |

Every call writes a `BroadcastIngestAccess` row (subject, destination ID,
time, and a bounded outcome: `issued`, `not_found`, `retired` or
`unavailable`) before anything is returned, so a failed audit write returns no
key. The key is never stored, logged, put in an error, a metric label or the
audit row. The route is not an MCP capability (Appendix A lists it as
excluded because it returns a credential). `alcantara_broadcast_destination_operations_total`
counts it as `action="ingest"` with `result` `succeeded` or `failed`.

The list of destinations without keys is the existing
`GET /broadcast/destinations` (`broadcast.view`). It lists only the caller's team's
destinations (every destination where no team is configured, which production
refuses), so it never offers one the ingest route would answer 404 for. A
destination with no team is not listed until its `teamId` is stamped. A destination created by a
caller with a team (HTTP or MCP) is stamped with that team; with no team
configured it is not stamped.

The other destination routes are confined to the caller's team the same way (#122), over HTTP and
MCP (which acts as the station's team):

- The program view (`GET /broadcast/programs/:programId`) offers only the caller's team's
  destinations, exactly what a start would accept.
  Its downstream state names only those destinations too. The active and pending selections
  list only the caller's destination ids, and their `count` is the number of those ids, not
  the executor's whole selection. The selection's `version` and `selectionHash` still identify
  the executor's selection.
- Retire and restore find only the caller's team's destination; another team's is `404`.
- Reorder (`PUT /broadcast/destinations/order`) orders only the caller's team's catalog: the
  request lists exactly that team's destinations, or it is refused with `400`. Other teams' order
  is not touched.
- A reload or start accepts only the caller's team's current destinations; another team's id is
  refused like a missing or retired one (`400`), including in a replayed selection version.

With no team configured, every route acts on every destination, as before. Stop selects no
destination and takes no team.

## Immutability and idempotency

Catalog entries are mutable planning records. Every reload or Start instead
uses an immutable database snapshot containing its own display metadata and
exact reference versions. Editing or retiring a catalog entry therefore cannot
change a running session. Retired entries are rejected from every later Start,
including an attempted replay of an older selection version.

Every command has a stable operator-supplied command ID and a canonical request
hash. Replaying the same ID and semantic request returns the recorded result or
retries the same downstream command. Reusing an ID for a different action,
selection, or program returns `409`. Alcantara allocates a program-scoped
sequence above both its local next value and Alana's last accepted sequence.

## State and recovery

`GET /broadcast/programs/{programId}` reconciles Alana before returning state.
Unreachable or invalid downstream state is explicit `available: false`; it is
never converted into Stopped. Partial or mismatched destination acknowledgement
is degraded/failure and never Running.

The same answer carries `chain`: how the program is on air through the Condell
orders. For the renderer, the distributor and the deliverer it gives the state
each service reported when it answered the last order (a start, a change or a
renewal, so at most one renewal old), whether its input is connected, and the
state and last error of each output. A refused or unanswered order is that
role's `error`. `chain` is null when the program is not on air. It is read from
what Alcantara already receives on its order port, so it is reported when
Alana's lifecycle API cannot be reached, which is the case for a renderer that
publishes only its order port (Alana on the Helix cluster): there `available`
is false and `chain` is the state to read.

An explicit destination reload is allowed only when Alana reports requested and
actual Stopped with no transition. An active broadcast must be explicitly
Stopped before a changed selection can be reloaded. After an Alcantara restart,
the next read reconciles Alana and the next command advances beyond Alana's
persisted sequence. Executors continue in their last commanded state while
Alcantara is unavailable.

Recovery order:

1. Restore Alana reachability and inspect requested/actual state.
2. If Running or Degraded, do not edit the active selection; confirm Stop and
   wait for an exact Stopped acknowledgement.
3. Select current catalog entries and use **Reload while stopped** to validate
   the next immutable version.
4. Confirm Start. Investigate Alana/Croccante if the selection hash, count, or
   destination IDs do not match; do not bypass Alana.

## Configuration and observability

Production loads `alanaControlUrl` and `alanaControlToken` from the allowlisted
Alcantara Secrets Manager payload. During the documented file-mount migration,
`ALANA_CONTROL_TOKEN_FILE` and the non-secret `ALANA_CONTROL_URL` may be used
alongside the Palazzo executor token file. Local Compose supplies explicit
fictional values and routes the `main` program through the shared private Alana
recording-and-destination fixture, requiring no AWS access.

The private metrics endpoint exposes:

- `alcantara_dependency_operations_total{dependency="alana",operation=...}`
  and `alcantara_dependency_duration_seconds` for bounded `status`, `reload`,
  `start`, `stop`, and (for program fillers) `profile` and `prepare`
  dependency operations.
- `alcantara_broadcast_destination_operations_total{action,result}` for bounded
  reload/Start/Stop outcomes, key creation and replacement, and the secret's scheduled
  deletion and its cancellation on retire and restore (`retire_secret`, `restore_secret`).

Exact destination IDs, selection versions, hashes, references, program IDs, and
error bodies are deliberately absent from metric labels.

Start also binds the program television filler when one is configured; see
[`program-filler.md`](program-filler.md).

## Taking a channel over from the desktop studio

Owner, 2026-12-25. When the renderer (Alana) is gone, Croccante and Copacabana hold every output on the channel's
standby card. The desktop studio (Carmencita) can put the program back: it renders the program itself, and its Go
live lists one **Take over \<program\>** destination for every TV program switched to Broadcast. Going live to it
publishes into that program's place in the chain (Croccante's ingest, with the chain's publish-only credential), and
Croccante switches from the card to the studio's picture inside the connections it already holds, so no destination
reconnects. When the studio stops, the card returns, and the renderer takes its place back when it reconnects.

- Croccante admits the studio only while the program has no publisher. With the renderer connected, the studio is
  refused; this is for an outage, not for pushing the renderer aside.
- `GET /broadcast/destinations?takeover=1` lists them; without the parameter the list is unchanged, so the console's
  own destination lists never show them. `POST /broadcast/destinations/takeover--<stream id>/ingest` issues the
  address and the publish name (`<stream id>?key=<credential>`), under the same permission and audit row as any
  other destination.
- `CONDELL_TAKEOVER_INGEST_URL` is the address of Croccante's ingest that a studio can reach. Today it is Helix's
  LAN address, so a takeover works only from the home network and only while Helix is up. It becomes the outage
  path once Croccante runs away from Helix; change the variable then. Unset, no takeover destination exists.
