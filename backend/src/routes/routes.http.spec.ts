/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- parsed HTTP bodies are untyped */
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AuthModule } from '../auth/auth.module';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { ObservabilityModule } from '../observability/observability.module';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import { ProgramTeamAccess } from '../tenancy/program-team-access';
import { ProgramTeamInterceptor } from '../tenancy/program-team.interceptor';
import { WebrtcService } from '../webrtc/webrtc.service';
import { RoutesController } from './routes.controller';
import { RoutesService } from './routes.service';
import {
  READINESS_NOT_CHECKED,
  TAKE_GATE,
  type SourceTakeCheck,
} from './take-gate';
import type { SourceKey } from './routes.contract';

// gaulatti/alcantara#899, through the real guard, program-team interceptor, HTTP stack and Postgres. CI's coverage
// step starts this database; a local run sets DATABASE_URL to its own disposable one.
const CI_DATABASE_URL =
  'postgresql://alcantara:alcantara-ci-password@127.0.0.1:5432/alcantara_ci?schema=public';

const team = 920_000 + (process.pid % 10_000);
const prefix = `routes-${randomUUID()}`;
const mine = `${prefix}-mine`;
const other = `${prefix}-other`;

/** The TAKE gate a test sets: every source ready (unchecked) unless a test says otherwise. */
let gateAnswer: (keys: SourceKey[]) => SourceTakeCheck[] = (keys) =>
  keys.map((sourceKey) => ({
    sourceKey,
    ready: true,
    reason: READINESS_NOT_CHECKED,
  }));
const broadcasts: Array<{ programId: string; data: any }> = [];

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    ObservabilityModule,
    AuthModule,
  ],
  controllers: [RoutesController],
  providers: [
    PrismaService,
    ProgramTeamAccess,
    { provide: APP_INTERCEPTOR, useClass: ProgramTeamInterceptor },
    RoutesService,
    {
      provide: ProgramService,
      useValue: {
        broadcastUpdate: (programId: string, data: unknown) =>
          broadcasts.push({ programId, data }),
      },
    },
    {
      provide: WebrtcService,
      useValue: {
        // No call room here: guests read as unknown.
        listParticipants: () => Promise.reject(new Error('LiveKit off')),
        onAirChanged: () => undefined,
      },
    },
    {
      provide: TAKE_GATE,
      useValue: {
        check: (_programId: string, keys: SourceKey[]) =>
          Promise.resolve(gateAnswer(keys)),
      },
    },
  ],
})
class RoutesHttpModule {}

describe('per-source routes over HTTP (gaulatti/alcantara#899)', () => {
  const environment = { ...process.env };
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let metrics: ManagedMetricsService;
  let token: string;
  let externalId: string;

  const call = (
    method: 'GET' | 'PATCH' | 'POST',
    url: string,
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload: payload as any }),
    });
  const routesOf = async (programId = mine) =>
    (await call('GET', `/program/${programId}/routes`)).json();

  beforeAll(async () => {
    process.env.DATABASE_URL ||= CI_DATABASE_URL;
    process.env.AUTH_MODE = 'test';
    process.env.TEST_AUTH_SECRET = 'test-secret-test-secret-test-secret-00';
    process.env.POMPEII_TEAM_ID = String(team);
    prisma = new PrismaService();
    await prisma.$connect();
    for (const [programId, teamId] of [
      [mine, team],
      [other, team + 1],
    ] as const) {
      await prisma.program.create({ data: { programId, teamId } });
      await prisma.programState.create({ data: { programId } });
    }
    await prisma.guestInvitation.create({
      data: {
        tokenHash: `${prefix}-token`,
        programId: mine,
        displayName: 'Guest Two',
        slotNumber: 2,
        expiresAt: new Date(Date.now() + 3_600_000),
        createdByIdentity: 'operator-test',
      },
    });
    const external = await prisma.externalSource.create({
      data: {
        teamId: team,
        name: 'Studio feed',
        transport: 'rtmp',
        lifecycle: 'connected',
        transportConfigCiphertext: 'fake-ciphertext',
        transportConfigNonce: 'fake-nonce',
        configKeyVersion: 1,
        createdBySubject: 'operator-test',
        programs: { create: [{ programId: mine }] },
      },
    });
    externalId = external.id;
    const moduleRef = await Test.createTestingModule({
      imports: [RoutesHttpModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    metrics = moduleRef.get(ManagedMetricsService);
    token = (await app.inject({ method: 'GET', url: '/__test/session' })).json()
      .accessToken;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.externalSource.deleteMany({ where: { id: externalId } });
    await prisma?.program.deleteMany({
      where: { programId: { in: [mine, other] } },
    });
    await prisma?.programState.deleteMany({
      where: { programId: { in: [mine, other] } },
    });
    await prisma?.$disconnect();
    process.env = environment;
  });

  beforeEach(() => {
    broadcasts.length = 0;
    gateAnswer = (keys) =>
      keys.map((sourceKey) => ({
        sourceKey,
        ready: true,
        reason: READINESS_NOT_CHECKED,
      }));
  });

  it('lists every known source, unrouted, with its connection', async () => {
    const routes = await routesOf();
    expect(routes.version).toBe(0);
    expect(routes.sources).toEqual([
      {
        sourceKey: `external:${externalId}`,
        online: 'connected',
        route: null,
      },
      { sourceKey: 'guest:2', online: 'unknown', route: null },
    ]);
  });

  it("refuses another team's program", async () => {
    const response = await call('GET', `/program/${other}/routes`);
    expect([403, 404]).toContain(response.statusCode);
  });

  it('sets Preview freely, bumps the version and tells the streams', async () => {
    const before = await routesOf();
    const response = await call('PATCH', `/program/${mine}/routes/guest:2`, {
      version: before.version,
      previewVideo: true,
      previewAudio: true,
    });
    expect(response.statusCode).toBe(200);
    const after = response.json();
    expect(after.version).toBe(before.version + 1);
    const guest = after.sources.find((s: any) => s.sourceKey === 'guest:2');
    expect(guest.route).toMatchObject({
      previewVideo: true,
      previewAudio: true,
      programVideo: false,
      programAudio: false,
      audioFollowsVideo: false,
    });
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].data).toMatchObject({
      type: 'routes_changed',
      programId: mine,
      version: after.version,
      routes: [{ sourceKey: 'guest:2', previewVideo: true }],
    });
  });

  it('never puts a source on Program through PATCH', async () => {
    const { version } = await routesOf();
    const response = await call('PATCH', `/program/${mine}/routes/guest:2`, {
      version,
      programVideo: true,
    });
    expect(response.statusCode).toBe(400);
    expect((await routesOf()).version).toBe(version);
  });

  it('refuses a stale version with the current routes, and changes nothing', async () => {
    const { version } = await routesOf();
    const response = await call('PATCH', `/program/${mine}/routes/guest:2`, {
      version: version - 1,
      previewVideo: false,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().routes.version).toBe(version);
    expect((await routesOf()).version).toBe(version);
    expect(broadcasts).toHaveLength(0);
  });

  it('refuses an unknown source, a missing version and an empty change', async () => {
    const { version } = await routesOf();
    for (const [key, body] of [
      ['guest-0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b', { version }],
      ['guest:9', { version, previewVideo: true }],
      ['guest:2', { previewVideo: true }],
      ['guest:2', { version }],
      ['guest:2', { version, previewVideo: 'yes' }],
    ] as const) {
      const response = await call(
        'PATCH',
        `/program/${mine}/routes/${key}`,
        body,
      );
      expect(response.statusCode).toBe(400);
    }
    expect((await routesOf()).version).toBe(version);
  });

  it('TAKE copies Preview to Program for every source on Preview, in one change', async () => {
    const before = await routesOf();
    const response = await call('POST', `/program/${mine}/routes/take`, {
      version: before.version,
    });
    expect(response.statusCode).toBe(201);
    const after = response.json();
    expect(after.version).toBe(before.version + 1);
    expect(
      after.sources.find((s: any) => s.sourceKey === 'guest:2').route,
    ).toMatchObject({
      previewVideo: true,
      programVideo: true,
      programAudio: true,
    });
    expect(broadcasts.at(-1)?.data.type).toBe('routes_changed');
    expect(await metrics.render('')).toMatch(
      /alcantara_routes_take_gate_total\{result="unchecked"\} [1-9]/,
    );
  });

  it('a refusal from the gate refuses the whole TAKE and changes nothing', async () => {
    const { version } = await routesOf();
    await call('PATCH', `/program/${mine}/routes/external:${externalId}`, {
      version,
      previewVideo: true,
    });
    const staged = await routesOf();
    gateAnswer = (keys) =>
      keys.map((sourceKey) => ({
        sourceKey,
        ready: sourceKey === 'guest:2',
        ...(sourceKey === 'guest:2' ? {} : { reason: 'no picture yet' }),
      }));
    const response = await call('POST', `/program/${mine}/routes/take`, {
      version: staged.version,
      sourceKeys: ['guest:2', `external:${externalId}`],
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().checks).toEqual([
      { sourceKey: 'guest:2', ready: true },
      {
        sourceKey: `external:${externalId}`,
        ready: false,
        reason: 'no picture yet',
      },
    ]);
    const after = await routesOf();
    expect(after.version).toBe(staged.version);
    expect(
      after.sources.find((s: any) => s.sourceKey === `external:${externalId}`)
        .route.programVideo,
    ).toBe(false);
    const text = await metrics.render('');
    expect(text).toMatch(
      /alcantara_routes_changes_total\{action="take_refused"\} [1-9]/,
    );
    expect(text).toMatch(
      /alcantara_routes_take_gate_total\{result="not_ready"\} [1-9]/,
    );
  });

  it('audio follows video: one version bump and one event per change, and the sound moves with the picture (#904)', async () => {
    const start = await routesOf();
    const before = broadcasts.length;
    const turnedOn = await call('PATCH', `/program/${mine}/routes/guest:5`, {
      version: start.version,
      audioFollowsVideo: true,
      previewVideo: true,
    });
    expect(turnedOn.statusCode).toBe(200);
    const on = turnedOn.json();
    expect(on.version).toBe(start.version + 1);
    expect(
      on.sources.find((s: any) => s.sourceKey === 'guest:5').route,
    ).toMatchObject({
      previewVideo: true,
      previewAudio: true,
      audioFollowsVideo: true,
    });
    expect(broadcasts).toHaveLength(before + 1);

    const taken = await call('POST', `/program/${mine}/routes/take`, {
      version: on.version,
      sourceKeys: ['guest:5'],
    });
    expect(taken.statusCode).toBe(201);
    const onProgram = taken.json();
    expect(onProgram.version).toBe(on.version + 1);
    expect(
      onProgram.sources.find((s: any) => s.sourceKey === 'guest:5').route,
    ).toMatchObject({
      programVideo: true,
      programAudio: true,
    });

    const off = await call('PATCH', `/program/${mine}/routes/guest:5`, {
      version: onProgram.version,
      programVideo: false,
    });
    expect(off.statusCode).toBe(200);
    const offJson = off.json();
    expect(offJson.version).toBe(onProgram.version + 1);
    expect(
      offJson.sources.find((s: any) => s.sourceKey === 'guest:5').route,
    ).toMatchObject({
      programVideo: false,
      programAudio: false,
    });
    expect(broadcasts).toHaveLength(before + 3);

    // Clear Preview too, so the Preview-based refusals below see only what they set up.
    const cleared = await call('PATCH', `/program/${mine}/routes/guest:5`, {
      version: offJson.version,
      previewVideo: false,
    });
    expect(cleared.statusCode).toBe(200);
    expect(
      cleared.json().sources.find((s: any) => s.sourceKey === 'guest:5').route,
    ).toMatchObject({
      previewVideo: false,
      previewAudio: false,
    });
  });

  it('takes a source off Program directly', async () => {
    const { version } = await routesOf();
    const response = await call('PATCH', `/program/${mine}/routes/guest:2`, {
      version,
      programVideo: false,
      programAudio: false,
    });
    expect(response.statusCode).toBe(200);
    expect(
      response.json().sources.find((s: any) => s.sourceKey === 'guest:2').route,
    ).toMatchObject({
      programVideo: false,
      programAudio: false,
      previewVideo: true,
    });
    expect(await metrics.render('')).toMatch(
      /alcantara_routes_changes_total\{action="program_off"\} [1-9]/,
    );
  });

  it('refuses a TAKE with nothing on Preview, or a malformed source list', async () => {
    const { version } = await routesOf();
    await call('PATCH', `/program/${mine}/routes/guest:2`, {
      version,
      previewVideo: false,
      previewAudio: false,
    });
    const cleared = await routesOf();
    await call('PATCH', `/program/${mine}/routes/external:${externalId}`, {
      version: cleared.version,
      previewVideo: false,
    });
    const empty = await routesOf();
    for (const body of [
      { version: empty.version },
      { version: empty.version, sourceKeys: 'guest:2' },
      { version: empty.version, sourceKeys: ['guest:0'] },
    ]) {
      const response = await call('POST', `/program/${mine}/routes/take`, body);
      expect(response.statusCode).toBe(400);
    }
    expect((await routesOf()).version).toBe(empty.version);
  });

  it('labels its metrics from a bounded set, from 0', async () => {
    const text = await metrics.render('');
    for (const action of ['preview', 'program_off', 'take', 'take_refused']) {
      expect(text).toContain(
        `alcantara_routes_changes_total{action="${action}"}`,
      );
    }
    for (const result of ['ready', 'not_ready', 'unchecked']) {
      expect(text).toContain(
        `alcantara_routes_take_gate_total{result="${result}"}`,
      );
    }
    metrics.recordRoutesChange('not-a-real-action');
    expect(await metrics.render('')).not.toContain('not-a-real-action');
  });
});
