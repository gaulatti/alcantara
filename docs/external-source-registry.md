# External source registry

Alcantara owns stable external-source identity at `/external-sources`. The
authenticated API is team-scoped by the Pompeii
authorization decision and uses the existing WebRTC read/operate permissions.
Sources are assigned to one or more existing programs; scenes using the
`video-stream` layout persist `externalSourceId` and reject embedded
`sourceUrl` values. Layouts never contain publisher credentials or pull URLs.

Transports are RTMP, WHIP, HLS, SRT and MP4 (an `https` file, played once). Push-source creation returns
one random publisher secret exactly once. Only its salted scrypt hash and
monotonic credential version are stored. Rotation revokes all prior versions,
clears transient ingress/participant identity, and returns a replacement once.
Deleting a source is a revocation: it retains audit identity while clearing
runtime references and revoking credentials.

HLS and MP4 accept only credential-free HTTPS URLs; SRT accepts only credential-free
`srt:` URLs. Initial configuration, redirect validation, and every reconciliation
resolve the hostname again and reject loopback, private, link-local, carrier
NAT, multicast, reserved, and metadata-address destinations. URLs are never logged.

Transport configuration is AES-256-GCM ciphertext authenticated to team and
stable source ID with a unique nonce. In addition to the private Palazzo and
Alana configuration, production supplies these allowlisted Secrets Manager
scalars:

```json
{
  "externalSourceConfigCurrentVersion": "1",
  "externalSourceConfigKeys": "{\"1\":\"base64-encoded-32-byte-root\"}"
}
```

Use a distinct random root per environment. To rotate, add a new version while
retaining old versions, set the current version, deploy, rewrite sources through
the update/reconciliation path, verify inventory, then remove old versions only
after the rollback window. Loss of a referenced root makes that configuration
unrecoverable; restore the secret or reconfigure the source. Startup fails
closed in production if the current key is absent or malformed.

## Running a source

Ingest runs in LiveKit Ingress (gaulatti/alcantara#896). A running source is the
participant `source-<id>` in the room `alcantara-<programId>`; that identity is
the stable input scenes and routing use. Starting never takes a source to
Preview or Program.

- `POST /external-sources/:id/start` `{ "programId": "…" }` creates the ingress
  in one of the source's programs. A push source also answers
  `publish: { url, streamKey }`: LiveKit generates that key and is what checks
  it (the registry's own `credential` authenticates nothing at Ingress). Starting
  again for the same program answers the running ingress; another program is
  `409 SOURCE_IN_USE`.
- `POST /external-sources/:id/stop` removes it. Revoking, rotating a credential,
  changing a pull address, or removing the running program also removes it.
- Reads answer `roomProgramId` and follow LiveKit: inactive is `waiting`,
  buffering `provisioning`, publishing `connected`, error `degraded`, complete
  `offline`. When LiveKit cannot be asked, the stored state stands.
- The TAKE gate and the routes read the stored state, so every 5 s the backend
  asks LiveKit about started sources (not offline or revoked) and writes a row
  only when its lifecycle or health changed, plus `lastConnectedAt` at most once
  a minute while it stays connected. A change counts as
  `action="sync",result="success"` and a failed pass as `result="failure"`.

On `/sources`, an operator adds an HLS or MP4 source (name, type, public `https`
address, programs), starts it on the selected program and stops it. A push source
that is running shows its publish URL and stream key.

A `video-stream` scene with an `externalSourceId` shows that source's
participant (`source-<id>`) from the program's room instead of its URL, with its
sound at the scene's stream volume; the page needs the program's renderer key.
When the source drops, the last frame holds. A route for `external:<id>` with
its Program picture off hides it and mutes it on the Program output. The public
program state carries `externalSourceId` for a scene that has one.

On `/scenes`, a scene on a video-stream layout chooses its source; the layout that
is a video stream alone requires one, and a mixed layout may instead play its URL.
Changing the scene to a layout without a video stream drops the source.

HLS and MP4 may be started. WHIP, RTMP and SRT answer
`409 SOURCE_TRANSPORT_NOT_ENABLED` until their endpoints are reachable and their
gates in [the ADR](adr-001-livekit-external-source-ingress.md) are met; the list
is `INGRESS_TRANSPORTS` in `external-source.ingress.ts`.
Without the Ingress service, `start` answers `503 INGRESS_UNAVAILABLE`.

For HLS and MP4 the backend follows and checks every redirect, then gives
Ingress the final address. Ingress fetches by itself, so a later redirect or an
HLS segment address is not checked here: block the Ingress host's egress to
private ranges before enabling pull sources in production.

`EXTERNAL_SOURCE_TEAM_QUOTA` defaults to 16 and is bounded to 1-100. Registry
operations expose `alcantara_external_source_operations_total{action,result}`;
inventory exposes `alcantara_external_source_inventory{transport,lifecycle}`.
All labels are fixed enums. Team IDs, source IDs, program IDs, URLs, credentials,
config, and errors never enter metric labels.

Reconciliation accepts only bounded lifecycle and health enums and updates
transient Ingress/participant references. A revoked source cannot reconcile.
Cleanup is explicit and idempotent through revocation or credential rotation;
neither path can auto-take a source to Preview or Program.

## Multi-quality HLS

Ingress fails when a pulled stream changes quality. When an HLS address is a playlist of several qualities, the backend
pulls one: the best no taller than the source's profile (1080 for `1080p30`, else 720), or, if the playlist gives no
heights, within 8 or 4 Mbit/s; the smallest if all are larger. That address is redirect-checked like the original. A
playlist whose audio is a separate rendition is pulled whole, since one variant would have no sound; Ingress may still
fail on it.
