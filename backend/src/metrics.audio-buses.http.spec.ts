/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- the Prisma and call-room fakes are untyped */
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
import { RoutesService } from './routes/routes.service';
import { NoReadinessTakeGate } from './routes/take-gate';

// gaulatti/alcantara#903: the routed sources on each audio bus, through the private scrape, with the bus label only.

const TOKEN = 'unit-test-scrape-token';

describe('GET /metrics: the audio buses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audio-buses-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
  let app: NestFastifyApplication;

  afterEach(async () => {
    await app?.close();
    delete process.env.METRICS_TOKEN_FILE;
    delete process.env.PALAZZO_ALLOWED_URLS;
  });

  it('exports each bus from 0, then the count the routes service read, and no other label', async () => {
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
    const scrape = async () => {
      const response = await request(app.getHttpServer())
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`)
        .expect(200);
      expect(response.text).toContain(
        '# TYPE alcantara_audio_bus_sources gauge',
      );
      const samples: Record<string, number> = {};
      for (const line of response.text.split('\n')) {
        if (!line.startsWith('alcantara_audio_bus_sources')) continue;
        const match =
          /^alcantara_audio_bus_sources\{bus="(program|preview)"\} (\d+)$/.exec(
            line,
          );
        expect(match).not.toBeNull();
        samples[match![1]] = Number(match![2]);
      }
      return samples;
    };

    expect(await scrape()).toEqual({ program: 0, preview: 0 });

    const prisma = {
      sourceRoute: {
        count: jest
          .fn()
          .mockImplementation(({ where }: { where: object }) =>
            Promise.resolve('programAudio' in where ? 2 : 3),
          ),
      },
    };
    const routes = new RoutesService(
      prisma as never,
      { broadcastUpdate: jest.fn() } as never,
      { onAirChanged: jest.fn() } as never,
      app.get(ManagedMetricsService),
      new NoReadinessTakeGate(),
    );
    await routes.onModuleInit();
    expect(await scrape()).toEqual({ program: 2, preview: 3 });
  });
});
