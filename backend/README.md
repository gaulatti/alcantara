<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Prometheus scrape boundary

The backend exposes authenticated Prometheus text format at `GET /metrics`.

The external-source control plane is documented in
[`../docs/external-source-registry.md`](../docs/external-source-registry.md).
Set `METRICS_TOKEN_FILE` to a root-readable file containing one bearer token;
the default path is `/run/secrets/alcantara-metrics-token`. The endpoint returns
`503` when the file is absent and `401` when the request does not provide the
matching `Authorization: Bearer …` header. Deploys provision that file from the
`metrics_bearer_token` field of the production config secret. See
[`../docs/radio-telemetry.md`](../docs/radio-telemetry.md#metrics) for metric
families, bounded-label rules, verification, and the central deployment
dependency.

## Project setup

```bash
$ pnpm install
```

## Compile and run the project

```bash
# development
$ pnpm run start

# watch mode
$ pnpm run start:dev

# production mode
$ pnpm run start:prod
```

## Run tests

```bash
# unit tests
$ pnpm run test

# e2e tests
$ pnpm run test:e2e

# test coverage
$ pnpm run test:cov
```

Quick CI runs the unit tier, `pnpm exec jest -c jest.unit.config.cjs`, with no
database. A unit spec mocks its database, cache, HTTP and queue dependencies. A
spec that needs a real PostgreSQL or a listening server is named `*.db.spec.ts`,
`*.tenancy.spec.ts`, `*.http.spec.ts` or `*.migration.spec.ts`; the unit tier
skips those by name, and the promotion job runs every spec. When a suite covers
both, its logic goes in a mocked `name.spec.ts` and its queries in `name.db.spec.ts`.

HTTP specs that use supertest start their app with `listenOnLoopback`
(`backend/test/loopback-supertest.ts`) before the first request. supertest's own
idle `listen(0)` binds every address, and on macOS the kernel can give it a port
that another process holds on `127.0.0.1` alone; the request then reaches that
process and the spec sees a 404 or an empty answer. Do not call
`request(app.getHttpServer())` on an app that was not started this way
(gaulatti/alcantara#310).

`src/tenancy/scoped-prisma.db.spec.ts` runs against a real, migrated PostgreSQL
database named `alcantara_ci` on localhost; it never mocks Prisma. CI starts and
migrates that database before `test:coverage`, so the spec uses CI's documented
URL when `DATABASE_URL` is unset. Locally, start a disposable PostgreSQL, run
`pnpm run db:migrate:deploy` against its `alcantara_ci` database and set
`DATABASE_URL` to it; without one, this spec fails with a message naming the
missing database. It refuses any host other than localhost and any database other
than `alcantara_ci`.

The PostgreSQL integration and migration specs skip unless they can reach a database
(gaulatti/alcantara#82). `DATABASE_URL` enables `library-change.integration.db`,
`operator-change-recorder.integration.db`, `radio-settings.operator-change.integration.db`,
`program-team-backfill.migration`, `change-record-team-backfill.db` and
`radio-settings-new-row-defaults.db`. `ALCANTARA_MIGRATION_TEST_DATABASE_URL` names a
server where the migration specs (`operator-change.migration`,
`operator-change-library.migration`, `giorgia-chyron-clock.migration`) may create scratch
databases; the CI user can, so CI points it at the same `alcantara_ci` server.
`media-analysis/ffmpeg-audio.fixtures.spec.ts` runs the real `ffmpeg` and `ffprobe`
and skips where they are not installed. Its cue points depend on the ffmpeg version:
they pass on production's 8.1.3 and fail on the Ubuntu runner's apt 8.0.1. CI therefore
runs `ffmpeg` and `ffprobe` from the image `backend/Dockerfile` builds from (the
`.nvmrc` Node Alpine image with `apk add ffmpeg`), through shims on the runner's PATH.
CI sets both URLs on the coverage step, so none of these skip there. Locally, use the `pgvector/pgvector:pg17`
image CI uses (a migration needs the `vector` extension), migrate it, and export both URLs.

These specs share one database and run in parallel, so a spec must not change shared
tables or leave rows behind: run schema-changing SQL on copies in a schema of its own,
inside a transaction that is rolled back, as `program-table.migration` and
`library-team-backfill.migration` do (gaulatti/alcantara#678).

## Deployment

The production image installs exactly the versions in the workspace `pnpm-lock.yaml`,
the same ones CI tests (gaulatti/alcantara#581). It builds from the repository root
(`docker build -f backend/Dockerfile .`), so the lockfile is in the build context.
`backend/Dockerfile.dockerignore` limits that context to the workspace manifests, the
lockfile and the backend source. `pnpm install --frozen-lockfile` fails the build when
the lockfile is out of step with a `package.json`; run `pnpm install` at the root and
commit the lockfile. In the image the backend lives at `/app/backend`, which is the
working directory, and the RDS bundle stays at `/app/certs`.
`backend/test/backend-image-lockfile.test.js` (`test:deployment`) fails if the image or
the deploy workflow goes back to a floating install.

The development image (`backend/Dockerfile.dev`, used by Compose for `backend`,
`alana-recording-fixture` and the access fake) installs the same lockfile the same way
(gaulatti/alcantara#590). Compose builds it from the repository root
(`context: .`, `dockerfile: backend/Dockerfile.dev`), with
`backend/Dockerfile.dev.dockerignore` limiting the context. In that image too the
backend lives at `/app/backend`, so Compose mounts `backend/src`, `backend/prisma`,
`tsconfig.json` and `nest-cli.json` there. A change to `backend/package.json` or
`pnpm-lock.yaml` rebuilds it under `docker compose watch`; a lockfile out of step fails
`docker compose build backend`.

Production uses committed Prisma migrations. The deployment workflow runs
`pnpm run db:migrate:deploy` in a one-shot container before replacing the live
backend, and the image repeats the same idempotent command before application
startup. The command safely baselines recognized PostgreSQL databases that were
previously created with `prisma db push`, then runs `prisma migrate deploy`.
Fresh databases replay the PostgreSQL baseline normally. Production never uses
`prisma db push` or waits for interactive schema confirmation. CI applies the
complete migration history twice against a fresh PostgreSQL database to verify
both non-interactive execution and repeatability.

The application process uses the code-owned `broadcast/production/config`
secret identifier and requires `AWS_REGION` in production. Before constructing
Nest providers it loads the allowlisted `palazzoAllowedUrls`,
`alanaControlToken`, `alanaControlUrl`,
`externalSourceConfigCurrentVersion`, and `externalSourceConfigKeys` fields from
that Secrets Manager payload. Missing, malformed, or unavailable configuration
fails startup; tokens and encryption keys are never frontend variables or
Docker build arguments. The GitHub deployment workflow performs the same
value-redacting payload check before registry login, image build, or push. See
[`../docs/radio-telemetry.md`](../docs/radio-telemetry.md),
[`../docs/broadcast-destinations.md`](../docs/broadcast-destinations.md),
[`../docs/program-recording.md`](../docs/program-recording.md), and
[`../docs/external-source-registry.md`](../docs/external-source-registry.md).

The deployment workflow keeps the existing host path when the repository
variable `ON_PREMISES` is exactly `true`. When it is false or absent, GitHub
OIDC assumes the `alcantara-github-deploy` role and uses SSM to deploy to the
single EC2 host tagged `Name=macondo-services`. The service-owned stack in
`infra/aws` owns that role, the API DNS record, and the Cumulus host grants for
media storage. Macondo grants its instance role access to the database
secrets it provisions. Set the `ARAUCO_SECRET_ARN` repository secret (an
identifier, not a credential, kept as a secret so the public Actions log masks
it) and the `MEDIA_S3_BUCKET` repository variable; the container resolves Arauco
credentials through the instance profile and requires TLS for the RDS
connection with Amazon's bundled RDS CA and full hostname verification, so
database credentials never pass through GitHub or appear in Docker
configuration.

Both production host paths use Docker's bounded host-local `local` log driver
(`max-size=10m`, `max-file=3`). Application stdout and stderr remain available
through `docker logs`; startup, restart, and rollback do not require a
CloudWatch Logs group or writer grant. See
[`../docs/production-backend-logging.md`](../docs/production-backend-logging.md)
for cutover validation and rollback.

The production backend image includes PostgreSQL 17 client tools and writes an
encrypted logical database backup to the existing media bucket at the top of
every UTC hour. Uploads are content-checked and verified through S3 metadata
before success is recorded. See
[`../docs/production-database-backups.md`](../docs/production-database-backups.md)
for paths, metrics, recovery checks, and the separate retention-policy boundary.

Before the running container is stopped, the Cumulus deploy starts the new
image once as a read-only deploy candidate and requires it to answer; a
candidate that fails leaves the running backend untouched. See
[`../docs/deploy-candidate.md`](../docs/deploy-candidate.md).

The Cumulus path deliberately refuses to migrate or start against a fresh,
empty Arauco database. Restore the production backup first. Deployment checks
for the restored `ProgramState` table and at least one program row before it
runs the committed Prisma migrations. The backend listens only on loopback and
nginx terminates TLS for `api.alcantara.gaulatti.com` with buffering disabled
for SSE and WebSocket traffic. Cumulus nginx accepts request bodies up to 210 MB
so multipart overhead does not prevent the backend from enforcing its 200 MB
per-file upload limit. LiveKit does not run on Cumulus: it runs on Helix, and the
backend reaches it at the public name in the runtime secret ([docs/calls.md](../docs/calls.md)).

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ pnpm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
