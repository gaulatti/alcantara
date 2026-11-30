# Alcántara AWS infrastructure

This CDK app owns Alcántara-specific AWS integration. Macondo owns only the
shared Cumulus host, network, and Arauco database. This stack owns:

- `alcantara-github-deploy`, restricted to `gaulatti/alcantara` `main`, read-only
  access to `broadcast/production/config` for the pre-build secret contract
  gate, and SSM commands to the EC2 instance tagged `Name=macondo-services`;
- the host grants for Alcántara media storage;
- `api.alcantara.gaulatti.com` pointing to the Cumulus Elastic IP; and
- `livekit.alcantara.gaulatti.com`, a CNAME to `helix.gaulatti.com`, where
  production LiveKit runs (gaulatti/alcantara#354; see `infra/README.md`); and
- call recording storage (gaulatti/alcantara#897): the private bucket
  `alcantara-call-recordings-<account>`, the IAM user `alcantara-call-egress`,
  which may only add objects under `calls/`, and its access key in the secret
  `alcantara/call-recording/egress`, read by whoever runs
  `infra/helix/egress-up.sh`. Recordings move to Glacier Instant Retrieval after
  30 days and are deleted after 90; the bucket survives deleting the stack.

The media-storage grant also supports the production backend's hourly logical
database backups under `postgres-backups/alcantara/`. This stack does not own
Arauco's native RDS recovery settings or the shared bucket's lifecycle policy;
those remain separate infrastructure boundaries.

Copy `.env.example` to `.env`, populate it with the non-secret identifiers from
the deployed Macondo stack, export those values, then validate:

```bash
set -a
. ./.env
set +a
pnpm install --frozen-lockfile
pnpm test
pnpm run build
pnpm exec cdk diff AlcantaraInfrastructureStack
```

Macondo grants the Cumulus instance role read access to the database secrets it
provisions. Alcántara's containers receive only the non-secret Arauco secret
identifier and resolve credentials through that instance profile. The existing
Route 53 record must be adopted into this stack during the first deployment
rather than duplicated. After deployment, set the GitHub repository secret
`ARAUCO_SECRET_ARN` (a secret so the public Actions log masks it) and the
repository variable `MEDIA_S3_BUCKET` to the corresponding identifiers. The
Alcantara runtime secret identifier comes from the `ALCANTARA_CONFIG_SECRET_ID`
repository secret. Deploy this stack's least-privilege role update
before enabling the pre-build deployment gate.

The Cumulus role may create, write, read, describe, delete and restore secrets
only under `alcantara/destinations/*` (the broadcast destination keys the backend
writes). After this stack applies, the hand-made inline policy with the same grant
can be removed.

Application logging is intentionally absent from this stack. Production
containers retain bounded host-local logs, so the Cumulus role needs no
CloudWatch Logs writer actions and Alcantara does not look up or create an
application log group.
