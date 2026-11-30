import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { corsOptions } from './cors';

@Controller('probe')
class ProbeController {
  @Get()
  probe() {
    return { ok: true };
  }
}

@Controller()
class ProgramProbeController {
  @Get('program/:programId/state')
  state() {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController, ProgramProbeController] })
class ProbeModule {}

// The CORS policy as the API applies it (Fastify, enableCors), over HTTP.
describe('CORS policy over HTTP', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestFastifyApplication>(
      ProbeModule,
      new FastifyAdapter(),
      { logger: false },
    );
    app.enableCors(corsOptions());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  const preflight = (origin: string) =>
    app.inject({
      method: 'OPTIONS',
      url: '/probe',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });

  it.each([
    'tauri://localhost',
    'http://tauri.localhost',
    'https://alcantara.gaulatti.com',
  ])('lets %s call the API', async (origin) => {
    const response = await preflight(origin);
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-headers']).toContain(
      'Authorization',
    );
  });

  it('answers an unknown origin without CORS headers, and without a server error', async () => {
    const response = await preflight('https://unknown.example');
    expect(response.statusCode).toBeLessThan(500);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();

    const get = await app.inject({
      method: 'GET',
      url: '/probe',
      headers: { origin: 'https://unknown.example' },
    });
    expect(get.statusCode).toBe(200);
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('never lets the opaque null origin call the API', async () => {
    const response = await preflight('null');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

// In production a page served from localhost is not the console's: only the listed origins call the API.
describe('CORS policy over HTTP, in production', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestFastifyApplication>(
      ProbeModule,
      new FastifyAdapter(),
      { logger: false },
    );
    app.enableCors(corsOptions({ NODE_ENV: 'production' }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  const preflight = (origin: string) =>
    app.inject({
      method: 'OPTIONS',
      url: '/probe',
      headers: { origin, 'access-control-request-method': 'GET' },
    });

  it.each([
    'https://alcantara.gaulatti.com',
    'tauri://localhost',
    'http://tauri.localhost',
  ])('still lets %s call the API, with credentials', async (origin) => {
    const response = await preflight(origin);
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it.each([
    'http://localhost',
    'https://localhost:5173',
    'http://127.0.0.1:3000',
    'null',
  ])('refuses %s', async (origin) => {
    const response = await preflight(origin);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

// The Fifth Bell page reads only its own program (alcantara#25): its origins are held to fifthbell's read
// routes and the public output token, and get nothing else, in production as everywhere.
describe('CORS policy over HTTP, for a program-scoped origin', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestFastifyApplication>(
      ProbeModule,
      new FastifyAdapter(),
      { logger: false },
    );
    app.enableCors(corsOptions({ NODE_ENV: 'production' }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  const preflight = (origin: string, url: string, method: string) =>
    app.inject({
      method: 'OPTIONS',
      url,
      headers: { origin, 'access-control-request-method': method },
    });

  it.each([
    ['https://cdn.fifthbell.com', '/program/fifthbell/state', 'GET'],
    ['https://cdn.fifthbell.com', '/program/fifthbell/events?since=1', 'GET'],
    ['https://fifthbell.com', '/program/fifthbell/stingers', 'GET'],
    ['https://cdn.fifthbell.com', '/webrtc/public-output-token', 'POST'],
  ])('lets %s %s (%s)', async (origin, url, method) => {
    const response = await preflight(origin, url, method);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
  });

  it.each([
    ['https://cdn.fifthbell.com', '/program/modoitaliano.fm/state', 'PUT'],
    ['https://cdn.fifthbell.com', '/scenes', 'GET'],
    [
      'https://cdn.fifthbell.com',
      '/program/fifthbell/scenes/16/activate',
      'POST',
    ],
    ['https://fifthbell.com', '/probe', 'GET'],
    ['https://cdn.fifthbell.com', '/webrtc/renderer-source-token', 'POST'],
  ])('refuses %s %s (%s)', async (origin, url, method) => {
    const response = await preflight(origin, url, method);
    expect(response.statusCode).toBeLessThan(500);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    '/program/modoitaliano.tv/state',
    '/program/main/events',
    '/program/modoitaliano.fm/stingers',
  ])(
    "keeps fifthbell's public origins off another program's reads (%s)",
    async (url) => {
      for (const origin of [
        'https://cdn.fifthbell.com',
        'https://fifthbell.com',
      ]) {
        const response = await preflight(origin, url, 'GET');
        expect(response.statusCode).toBeLessThan(500);
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
      }
    },
  );

  it.each(['tauri://localhost', 'http://tauri.localhost'])(
    'lets the pilot origin %s operate fifthbell and every other program',
    async (origin) => {
      for (const [url, method] of [
        ['/program/fifthbell/scenes/16/activate', 'POST'],
        ['/program/modoitaliano.tv/state', 'PUT'],
        ['/scenes', 'GET'],
      ]) {
        const response = await preflight(origin, url, method);
        expect(response.headers['access-control-allow-origin']).toBe(origin);
      }
    },
  );

  it('answers the actual GET of its program with the CORS header, and a write without it', async () => {
    const own = await app.inject({
      method: 'GET',
      url: '/program/fifthbell/state',
      headers: { origin: 'https://cdn.fifthbell.com' },
    });
    expect(own.statusCode).toBe(200);
    expect(own.headers['access-control-allow-origin']).toBe(
      'https://cdn.fifthbell.com',
    );
    const write = await app.inject({
      method: 'POST',
      url: '/program/fifthbell/state',
      headers: { origin: 'https://cdn.fifthbell.com' },
    });
    expect(write.headers['access-control-allow-origin']).toBeUndefined();
  });

  it("keeps another configured origin off fifthbell's routes, and on the rest", async () => {
    const previous = process.env.ALLOWED_ORIGINS;
    process.env.ALLOWED_ORIGINS = 'https://partner.example';
    const scoped = await NestFactory.create<NestFastifyApplication>(
      ProbeModule,
      new FastifyAdapter(),
      { logger: false },
    );
    scoped.enableCors(corsOptions({ NODE_ENV: 'production' }));
    await scoped.init();
    await scoped.getHttpAdapter().getInstance().ready();
    const ask = (url: string) =>
      scoped.inject({
        method: 'OPTIONS',
        url,
        headers: {
          origin: 'https://partner.example',
          'access-control-request-method': 'GET',
        },
      });
    expect(
      (await ask('/program/fifthbell/state')).headers[
        'access-control-allow-origin'
      ],
    ).toBeUndefined();
    expect(
      (await ask('/program/modoitaliano.fm/state')).headers[
        'access-control-allow-origin'
      ],
    ).toBe('https://partner.example');
    await scoped.close();
    if (previous === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = previous;
  });

  it('keeps the console origin on every program', async () => {
    const response = await preflight(
      'https://alcantara.gaulatti.com',
      '/program/fifthbell/state',
      'GET',
    );
    expect(response.headers['access-control-allow-origin']).toBe(
      'https://alcantara.gaulatti.com',
    );
  });
});
