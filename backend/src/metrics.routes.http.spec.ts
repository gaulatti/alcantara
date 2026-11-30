import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { listenOnLoopback } from '../test/loopback-supertest';
import { MetricsController } from './metrics.controller';
import { ManagedMetricsService } from './observability/managed-metrics.service';
import { MetricsTokenGuard } from './observability/metrics-token.guard';
import { PalazzoMetricsPassthrough } from './observability/palazzo-metrics.passthrough';
import { RadioMetricsService } from './radio/radio-metrics.service';
import { PALAZZO_FETCH } from './radio/palazzo-machine.client';

// gaulatti/alcantara#899: the routes counters through the private scrape: every bounded label from 0, then the counts
// recorded, and nothing outside the bounded sets.

const TOKEN = 'unit-test-scrape-token';

describe('GET /metrics: the source routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'routes-metrics-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
  let app: NestFastifyApplication;

  afterEach(async () => {
    await app?.close();
    delete process.env.METRICS_TOKEN_FILE;
    delete process.env.PALAZZO_ALLOWED_URLS;
  });

  async function start() {
    process.env.METRICS_TOKEN_FILE = tokenFile;
    process.env.PALAZZO_ALLOWED_URLS = 'http://palazzo:3100';
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true })],
      controllers: [MetricsController],
      providers: [
        ManagedMetricsService,
        MetricsTokenGuard,
        PalazzoMetricsPassthrough,
        RadioMetricsService,
        { provide: PALAZZO_FETCH, useValue: jest.fn() },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    await listenOnLoopback(app.getHttpServer());
  }

  // A guest card's one-click control: every action and result from 0, then what was recorded, bounded.
  it('exports the guest on air counter from 0, then what was recorded, with bounded labels only', async () => {
    await start();
    const scrape = async () => {
      const response = await request(app.getHttpServer())
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`)
        .expect(200);
      const samples: Record<string, number> = {};
      for (const line of response.text.split('\n')) {
        if (!line.startsWith('alcantara_guest_on_air_total')) continue;
        const match =
          /^alcantara_guest_on_air_total\{action="([a-z_]+)",result="([a-z_]+)"\} (\d+)$/.exec(
            line,
          );
        expect(match).not.toBeNull();
        samples[`${match![1]}:${match![2]}`] = Number(match![3]);
      }
      return samples;
    };
    const zero = {
      'put_on:success': 0,
      'put_on:refused': 0,
      'put_on:failed': 0,
      'take_off:success': 0,
      'take_off:refused': 0,
      'take_off:failed': 0,
    };
    expect(await scrape()).toEqual(zero);

    const metrics = app.get(ManagedMetricsService);
    metrics.recordGuestOnAir('put_on', 'success');
    metrics.recordGuestOnAir('put_on', 'success');
    metrics.recordGuestOnAir('take_off', 'refused');
    // Values outside the bounded sets are counted as unknown, never as themselves.
    metrics.recordGuestOnAir('guest:1', 'boom');
    expect(await scrape()).toEqual({
      ...zero,
      'put_on:success': 2,
      'take_off:refused': 1,
      'unknown:unknown': 1,
    });
  });

  it('exports each action and gate result from 0, then what was recorded, with bounded labels only', async () => {
    await start();
    const scrape = async () => {
      const response = await request(app.getHttpServer())
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`)
        .expect(200);
      const samples: Record<string, number> = {};
      for (const line of response.text.split('\n')) {
        if (!line.startsWith('alcantara_routes_')) continue;
        const match =
          /^alcantara_routes_(changes|take_gate)_total\{(action|result)="([a-z_]+)"\} (\d+)$/.exec(
            line,
          );
        expect(match).not.toBeNull();
        samples[`${match![1]}:${match![3]}`] = Number(match![4]);
      }
      return samples;
    };
    await request(app.getHttpServer()).get('/metrics').expect(401);

    expect(await scrape()).toEqual({
      'changes:preview': 0,
      'changes:program_off': 0,
      'changes:take': 0,
      'changes:take_refused': 0,
      'take_gate:ready': 0,
      'take_gate:not_ready': 0,
      'take_gate:unchecked': 0,
    });

    const metrics = app.get(ManagedMetricsService);
    metrics.recordRoutesChange('take');
    metrics.recordRoutesChange('preview');
    metrics.recordRoutesChange('preview');
    metrics.recordRoutesTakeGate('not_ready');
    // A value outside the bounded set is counted as unknown, never as itself.
    metrics.recordRoutesChange('guest:1');
    const after = await scrape();
    expect(after).toMatchObject({
      'changes:preview': 2,
      'changes:take': 1,
      'take_gate:not_ready': 1,
    });
    expect(Object.keys(after).some((key) => key.includes('guest'))).toBe(false);
  });
});
