import { Body, Controller, Module, Param, Post } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ProgramService } from './program.service';
import { TAKE_GATE } from '../routes/take-gate';

// gaulatti/alcantara#900: the scene TAKE's 409 over HTTP. The Fastify stack and Nest's exception mapping are real, and so
// is ProgramService.activateScene with its readiness gate; the route is a harness on the same path and body as
// POST /program/:programId/activate, and Prisma is a fake, so this runs without a database. Names are fictional.

const UUID = '3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b';

const state = {
  id: 7,
  programId: 'show-1',
  activeSceneId: 1,
  type: 'tv',
  scenes: [{ sceneId: 1 }, { sceneId: 2 }, { sceneId: 3 }],
};

const scenes: Record<
  number,
  {
    metadata: string | null;
    externalSourceId: string | null;
    layout: { componentType: string };
  }
> = {
  1: {
    metadata: null,
    externalSourceId: null,
    layout: { componentType: 'chyron' },
  },
  2: {
    metadata: JSON.stringify({ 'webrtc-guest': { slotNumber: 2 } }),
    externalSourceId: null,
    layout: { componentType: 'webrtc-guest' },
  },
  3: {
    metadata: null,
    externalSourceId: UUID,
    layout: { componentType: 'chyron' },
  },
};

const gate = { check: jest.fn() };
const prisma = {
  program: { findUnique: jest.fn(() => Promise.resolve({ teamId: null })) },
  programState: {
    findUnique: jest.fn(() => Promise.resolve(state)),
    update: jest.fn(() => Promise.resolve({})),
  },
  scene: {
    findUnique: jest.fn(({ where }: { where: { id: number } }) =>
      Promise.resolve(scenes[where.id] ?? null),
    ),
  },
};
const metrics = {
  recordRoutesTakeGate: jest.fn(),
  recordSceneHandoff: jest.fn(),
};

@Controller('program')
class SceneTakeHarness {
  constructor(private readonly programs: ProgramService) {}

  @Post(':programId/activate')
  activate(
    @Param('programId') programId: string,
    @Body() body: { sceneId: number },
  ) {
    return this.programs.activateScene(body.sceneId, programId);
  }
}

@Module({
  controllers: [SceneTakeHarness],
  providers: [
    {
      provide: ProgramService,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef) => {
        const service = new ProgramService(
          prisma as never,
          {} as never,
          {} as never,
          metrics as never,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          moduleRef,
        );
        // Start-up wires the song engine and output confidence; this test never plays audio, so it is skipped.
        service.onModuleInit = () => Promise.resolve();
        return service;
      },
    },
    { provide: TAKE_GATE, useValue: gate },
  ],
})
class HarnessModule {}

describe('scene TAKE over HTTP (#900)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [HarnessModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    gate.check.mockImplementation((_programId: string, keys: string[]) =>
      Promise.resolve(
        keys.map((sourceKey) => ({
          sourceKey,
          ready: false,
          reason: 'guest is not connected',
        })),
      ),
    );
  });

  it('answers 409 with the named checks for a guest scene that is not ready, and changes nothing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/program/show-1/activate',
      payload: { sceneId: 2 },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      message: 'Not every source is ready for TAKE',
      checks: [
        {
          sourceKey: 'guest:2',
          ready: false,
          reason: 'guest is not connected',
        },
      ],
    });
    expect(gate.check).toHaveBeenCalledWith('show-1', ['guest:2'], {
      requireVideo: true,
    });
    expect(prisma.programState.update).not.toHaveBeenCalled();
    expect(metrics.recordRoutesTakeGate).toHaveBeenCalledWith('not_ready');
  });

  it('answers 409 for an external-source scene that is not ready', async () => {
    gate.check.mockImplementationOnce((_p: string, keys: string[]) =>
      Promise.resolve(
        keys.map((sourceKey) => ({
          sourceKey,
          ready: false,
          reason: 'source is not connected',
        })),
      ),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/program/show-1/activate',
      payload: { sceneId: 3 },
    });
    expect(response.statusCode).toBe(409);
    const body: { checks: unknown } = response.json();
    expect(body.checks).toEqual([
      {
        sourceKey: `external:${UUID}`,
        ready: false,
        reason: 'source is not connected',
      },
    ]);
    expect(prisma.programState.update).not.toHaveBeenCalled();
  });

  it('never calls the gate for a graphics-only scene', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/program/show-1/activate',
      payload: { sceneId: 1 },
    });
    expect(response.statusCode).not.toBe(409);
    expect(gate.check).not.toHaveBeenCalled();
  });
});
