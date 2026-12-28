# Program recording control

> A program on air through Condell orders is recorded by Croccante: see
> [Programs on air through Condell orders](#programs-on-air-through-condell-orders) first. The rest of this page is the
> older recorder inside Alana, which every other program still uses; Alana's control API is not reachable since Alana
> moved to Kubernetes, so for those programs the recorder answers unavailable. A call's sources are recorded
> separately ([calls.md](calls.md#recording)).

## Programs on air through Condell orders

The contract is [gaulatti/croccante#68](https://github.com/gaulatti/croccante/issues/68). Alcántara is written against
that issue, not against Croccante's code.

**Which programs.** A program whose media chain has broadcasting on and whose distribute address (its own, or the
default) answers as a Condell Distribute service. The reconciler must be on (`CONDELL_RECONCILER_ENABLED=true`).
Every other program keeps the Alana recorder below, unchanged. The routes, the permissions and the console panel are
the same for both.

**Start.** Alcántara first asks Croccante for the program's recordings. If Croccante has no recorder (it answers
`UNIMPLEMENTED`), the start is refused and the order is not touched. Otherwise Alcántara makes a new id
(`rec-<UTC time>-<6 hex>`, for example `rec-20261227T153012Z-a1b2c3`), stores it on the program's media chain row
(`MediaChain.recordingId`), and sends the Distribute order again with the label `recording.id` set to that id.
The program must be on air: a start off air is refused (`not-on-air`).

If the recording that is wanted has failed (Croccante answers `FAILED` or `EXPIRED`), a start replaces it: the label changes to a
new id, which closes the failed recording and opens another.

**Stop.** Alcántara clears the stored id and sends the Distribute order again without the label. Croccante then
closes the recording. A stopped recording cannot be resumed: a later start is a new recording.

**What a start or a stop sends.** One Distribute order to Croccante, the same as the one it already holds except for
the label and a higher generation. Nothing is sent to the render service (Alana) or to the deliver service
(Copacabana), and the outputs of the order do not change, so nothing on air reconnects. Distribute keeps its own
generation from then on; render and deliver keep theirs.

**Renewals and restarts.** The label is part of every Distribute order while the id is stored, so renewals keep it.
After a backend restart the orders are sent again from the database, with the same label: the recording is not
dropped and no second one is started.

**When the program leaves the air.** Its orders are stopped, which closes the recording, and the stored id is
cleared. The recording does not start again by itself the next time the program goes on air.

**State.** Read from the `recording` entry among the outputs Croccante answers the Distribute order with (the same
answers `chain` shows in the broadcast state), and from the list of recorded parts:

| Console state | Meaning                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idle`        | Nothing is wanted and nothing was recorded.                                                                                                                                |
| `requested`   | The label is set. Croccante answered `ACCEPTED` (armed, no media yet), or has not answered yet.                                                                            |
| `active`      | Croccante answered `LIVE`, or lists a part of this recording as `recording`.                                                                                               |
| `failed`      | Croccante answered `FAILED` or `EXPIRED`. For `FAILED`, `error` is its error code when it is one the console knows, else `unknown`. Also: the last recording left no file. |
| `finalizing`  | Nothing is wanted and the newest recording still has a part being written or closed.                                                                                       |
| `complete`    | Nothing is wanted and the newest recording has at least one file.                                                                                                          |

The order's answer is as old as the last renewal (a third of the lease, 30 seconds by default), so `requested` can
show for up to that long after media arrives unless a part is already listed.

**Recorded parts.** The status also carries `recordingId` (the recording wanted now, or `null`) and `recordings`:
the parts Croccante lists for the program's stream, newest first. Each has `id` (Croccante's id of the part),
`recordingId` (the label it was recorded under), `state` (`recording`, `finalizing`, `complete`, `partial`,
`failed`), `startedAt`, `endedAt`, `bytes`, `durationSeconds`, `sha256` and `downloadable`. One recording normally has several parts: Croccante starts a new one every hour, after the stream's source returns, and after a deploy or a takeover. They are all listed, each with its own download. Parts are kept by Croccante (50 GiB, 7 days) and can be
listed and downloaded after the program has left the air.

**Download.** `POST /program/{programId}/recording/download-ticket` issues the ticket as before.
`GET /program/{programId}/recording/file?ticket=…&recording=<part id>` streams that part's MPEG-TS
(`video/mp2t`, a `.ts` file name). Without `recording` it is the newest part that has a file. `Range` is honoured
(`bytes=N-`, `bytes=N-M`, `bytes=-N`): Alcántara asks Croccante to read from that byte. The file is passed on chunk by
chunk as the browser takes it; it is never held in memory. A part with no file yet answers 404, a range past the end 416. The console lists the parts under the recording status, each with a **Download .ts** button.

**Busy and refused downloads.** Croccante sends at most two downloads at once. A download it is too busy to start is
tried three times, 0.7 seconds apart, and then answers 503 `recorder-busy`. An offset Croccante says is outside the
file answers 416.

**Unavailable.** When the recorder cannot be used, the routes answer 503 with
`{"error":"RECORDING_UNAVAILABLE","reason":…,"message":…}`:

| `reason`                   | `message`                                                               |
| -------------------------- | ----------------------------------------------------------------------- |
| `recorder-not-implemented` | Croccante does not have a recorder yet.                                 |
| `recorder-not-reported`    | Croccante took the order but did not report a recording for it.         |
| `recorder-busy`            | Croccante is sending other recordings right now. Try again in a moment. |
| `recorder-refused`         | Croccante refused to give the recordings of this program.               |
| `recorder-unreachable`     | The recorder in Croccante could not be reached.                         |
| `token-unavailable`        | The service credential could not be read.                               |

A Croccante that answered `UNIMPLEMENTED` is not asked again for a minute. A stop still works while the recorder
is unavailable (the stop route, and `recording_stop` over MCP): it takes the label off the order.

If Croccante accepts a start and reports no `recording` entry, Alcántara takes the label off again and answers
`recorder-not-reported`. A start with a recording already wanted, a stop with none, and a start off air answer 409
with `reason` `already-active`, `not-active` or `not-on-air`.

**Who may see what.** The permissions are the ones in the table below (`alcantara:program:read` to read,
`alcantara:program:operate` to start, stop and download). A program of another team answers 404, as on every route
that names a program ([program-team-ownership.md](program-team-ownership.md)). Alcántara only ever asks Croccante
for the stream of the program in the request, and a download ticket works for the program it was issued for only.
Calls to Croccante use the same service credential as the orders; it is never logged or returned.

**Not here.** The tape (`/program/{programId}/tape`) is Alana's alone. Recordings are not uploaded anywhere and are
not converted to MP4.

## The recorder in Alana

Alcantara is the authenticated operator control plane for Alana's composed
Program recording, for every program that is not on air through Condell orders.

It does not capture, store, verify, serve, or delete media.
The consumed contract is the Alana recorder landed by
[`gaulatti/alana#16`](https://github.com/gaulatti/alana/pull/16), merge commit
`fcc1ec29a4239631d7fb146b2d9ea905103aa0f2`.

## Truthful state

The control panel shows only the bounded state returned by Alana:

- `disabled`: the Alana runtime has no recording control.
- `idle`: recording is enabled and no operation is active.
- `requested`: Start was accepted but capture is not yet confirmed.
- `active`: Alana confirmed capture. This is the only state that displays
  `REC`.
- `finalizing`: capture stopped, but the manifest and final artifact are not
  yet verified. Media is not safe to claim or publish.
- `complete`: Alana verified the manifest and final artifact.
- `failed`: recording failed. Alcantara keeps the independent broadcast
  controls usable and reports only Alana's bounded failure reason; it does not
  claim that a broadcast was live.

Duration, bytes, segment count, restart count, finalization state, and the disk
reserve are Alana-owned observations. Alcantara does not infer them or construct
paths to an artifact. A disk warning appears when remaining space approaches
Alana's configured reserve or retained bytes approach its quota.

## API and authorization

Alcantara exposes these authenticated routes:

| Method | Route                                  | Permission                  | Behavior                                     |
| ------ | -------------------------------------- | --------------------------- | -------------------------------------------- |
| `GET`  | `/program/{programId}/recording`       | `alcantara:program:read`    | Reconcile current Alana state                |
| `POST` | `/program/{programId}/recording/start` | `alcantara:program:operate` | Request independent capture                  |
| `POST` | `/program/{programId}/recording/stop`  | `alcantara:program:operate` | Stop capture and begin verified finalization |

Start and Stop require a bounded `Idempotency-Key`. Alcantara passes that exact
key to Alana and sends no command body. The browser disables a command while it
is in flight and retains the key after an ambiguous server failure so an
operator retry cannot repeat the side effect. Alana remains the durable
idempotency authority.

Stop requires an explicit browser confirmation. The landed Alana API has no
discard command, so Alcantara does not invent one. Artifact retention or
operator cleanup remains an Alana storage operation after capture is inactive;
it must not be represented as a recording Stop.

The browser reconciles on initial load, every 2.5 seconds, window focus,
visibility return, and network return. Browser state is never authoritative
after a reload or reconnect.

## Private service configuration

Production uses the code-owned Secrets Manager identifier
`broadcast/production/config`. The payload must contain the three exact private
service keys below and the external-source encryption fields documented in
[External source registry](external-source-registry.md). The loader ignores
every other key rather than injecting it into the process environment.

| Secret key           | Contract                                                                          | Owner                                                                         |
| -------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `palazzoAllowedUrls` | Existing comma-separated private origin allowlist                                 | Alcantara operator                                                            |
| `alanaControlToken`  | Exactly 64 lowercase hexadecimal characters (32 random bytes), with no whitespace | Alana operator generates; Alcantara secret owner installs the identical value |
| `alanaControlUrl`    | One private HTTP(S) origin                                                        | Alana operator supplies; Alcantara secret owner installs                      |

`alanaControlUrl` cannot contain credentials, a path, query, or fragment. Its
host must be a single-label service name, `localhost`, a `.localhost`, `.local`,
or `.internal` name, or a loopback/link-local/private IPv4 or IPv6 address.
Public IP addresses and public DNS names fail closed. The intended shared
Docker-network value is `http://alana:8080`; the production deployment ticket
must still prove private routing rather than treating syntax validation as a
network check.

The backend receives the token only as `ALANA_CONTROL_TOKEN`, after the startup
loader has selected and validated the secret. It is never a frontend variable,
Docker build argument, command-line value, metric label, or log field. Contract
and runtime preflight output names only the invalid field or a bounded failure;
it never echoes the secret document, URL, token, provider response, or
credential-bearing exception.

The deploy workflow streams the selected secret directly from Secrets Manager
into the zero-dependency contract validator before registry login, image build,
or push. The workflow role can read only this named secret. The validator does
not write a file or contact Alana. The target-host runtime preflight remains in
place before database migration or backend replacement so retrieval and image
startup fail closed at both boundaries.

During a bounded migration, production can instead supply
`ALANA_CONTROL_TOKEN_FILE` plus the approved service URLs and external-source
keyring. The Alana file must contain the same 64-character token, with an
optional final newline. No token or Alana address is exposed to the frontend.

Local Compose starts a committed, private `alana-recording-fixture` service for
the fictional `modoitaliano` recording program and `main` broadcast program.
It implements the landed recording status, Start/Stop, finalization,
authorization, idempotency, and destination-control contracts so both complete
browser-to-backend paths are testable without AWS, production media, an Alana
checkout, or a real recorder or executor. Its injected clock and scheduler make
requested, active, finalizing, complete, duplicate, conflict, unauthorized,
and not-active recording results deterministic in tests. It never produces
media or publishes a stream and is not a deployment substitute.

## Audit and metrics

Recording commands emit a structured log containing only the closed event,
action, result, and HTTP status. Program IDs, paths, tokens, artifact hashes,
provider bodies, and free-form errors are excluded.

The private authenticated Prometheus endpoint adds:

- `alcantara_recording_commands_total{action,result}` for bounded Start/Stop
  outcomes.
- `alcantara_recording_reconciliations_total{state,result}` for bounded Alana
  state reads.
- existing `alcantara_dependency_operations_total` and
  `alcantara_dependency_duration_seconds` with `dependency="alana"` and
  `operation="read"|"write"`.

These metrics show control-plane behavior only. Alana remains authoritative for
capture health, disk, segments, final artifact verification, and its recorder
metrics.

## Rollout and recovery

Issue #61 does not create or rotate a credential. For an authorized installation
or rotation, use only protected files and placeholder variables; never place a
token in shell history, command arguments, GitHub evidence, or a repository:

```bash
SECRET_ID='<alcantara-runtime-secret-id>'
NEW_SECRET_DOCUMENT='<protected-path-to-complete-new-secret-json>'
NEW_ALANA_TOKEN_FILE='<protected-path-to-new-alana-token>'
ALANA_TOKEN_DESTINATION='<alana-host-token-path>'

node backend/src/config/runtime-secret-contract-cli.js < "$NEW_SECRET_DOCUMENT"
aws secretsmanager put-secret-value \
  --secret-id "$SECRET_ID" \
  --secret-string "file://$NEW_SECRET_DOCUMENT"
install -m 0600 "$NEW_ALANA_TOKEN_FILE" "$ALANA_TOKEN_DESTINATION"
```

Alana accepts one token at a time, so first installation or rotation needs an
explicit bounded maintenance window for recording control. The Alana operator
owns token generation, the protected token file, and the Alana restart. The
Alcantara secret owner owns the matching `alanaControlToken` and
`alanaControlUrl` values. Record only the new and previous secret version IDs,
the image SHA, and timestamps. Restart Alana and then deploy/restart Alcantara;
do not enable recording until authenticated Status succeeds.

Keep the previous protected token file and secret version until the lifecycle
smoke passes. Placeholder-only rollback is:

```bash
SECRET_ID='<alcantara-runtime-secret-id>'
PREVIOUS_SECRET_VERSION_ID='<previous-version-id>'
FAILED_SECRET_VERSION_ID='<failed-version-id>'
PREVIOUS_ALANA_TOKEN_FILE='<protected-path-to-previous-alana-token>'
ALANA_TOKEN_DESTINATION='<alana-host-token-path>'

aws secretsmanager update-secret-version-stage \
  --secret-id "$SECRET_ID" \
  --version-stage AWSCURRENT \
  --move-to-version-id "$PREVIOUS_SECRET_VERSION_ID" \
  --remove-from-version-id "$FAILED_SECRET_VERSION_ID"
install -m 0600 "$PREVIOUS_ALANA_TOKEN_FILE" "$ALANA_TOKEN_DESTINATION"
```

Restart Alana and restore the previously recorded Alcantara image, then confirm
authenticated Status before reopening Start/Stop. Delete neither protected
token file nor secret version until rollback verification is complete.

Before deployment, install the two Alana fields in the production secret and
verify that the selected Alana runtime is on the shared private network and has
recording enabled. Exercise a bounded Start, observe `requested -> active`,
confirm Stop, observe `finalizing -> complete`, and verify the artifact directly
through Alana's documented operator boundary.

On an Alana outage or malformed response, Alcantara shows recording control as
unavailable and does not change the broadcast lifecycle. Recover Alana first;
the next scheduled or focus/reconnect reconciliation restores the authoritative
state. A `failed` recording must not stop, disable, or visually downgrade the
separate Program live controls.
