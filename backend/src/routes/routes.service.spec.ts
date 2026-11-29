/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- hand-rolled Prisma, call-room and metrics fakes are untyped */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RoutesService, externalOnline, guestOnline } from './routes.service';
import { NoReadinessTakeGate } from './take-gate';
import { ManagedMetricsService } from '../observability/managed-metrics.service';

// gaulatti/alcantara#899: the parts the HTTP spec can't reach (no call room there, and a program that exists).
function service(
  overrides: { participants?: unknown; state?: unknown; bumped?: number } = {},
) {
  const prisma = {
    programState: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          'state' in overrides
            ? overrides.state
            : { routesVersion: 3, programId: 'p' },
        ),
      updateMany: jest.fn().mockResolvedValue({ count: overrides.bumped ?? 1 }),
    },
    sourceRoute: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    },
    guestInvitation: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ slotNumber: 1 }, { slotNumber: 3 }]),
    },
    externalSourceProgram: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
  };
  const webrtc = {
    onAirChanged: jest.fn(),
    listParticipants: jest.fn().mockResolvedValue(
      overrides.participants ?? {
        participants: [
          { slotNumber: 1, connectionState: 'connected' },
          { slotNumber: 3, connectionState: 'reconnecting' },
          { slotNumber: null, connectionState: 'connected' },
        ],
      },
    ),
  };
  const metrics = new ManagedMetricsService();
  const routes = new RoutesService(
    prisma as never,
    { broadcastUpdate: jest.fn() } as never,
    webrtc as never,
    metrics,
    new NoReadinessTakeGate(),
  );
  return { routes, prisma, webrtc, metrics };
}
const gauge = async (metrics: ManagedMetricsService) =>
  (await metrics.render(''))
    .split('\n')
    .filter((line) => line.startsWith('alcantara_audio_bus_sources{'));

describe('RoutesService (gaulatti/alcantara#899)', () => {
  it("reads each guest's connection from the call room", async () => {
    const { routes } = service();
    await expect(routes.get('p')).resolves.toEqual({
      programId: 'p',
      version: 3,
      sources: [
        { sourceKey: 'guest:1', online: 'connected', route: null },
        { sourceKey: 'guest:3', online: 'reconnecting', route: null },
      ],
    });
  });

  it('answers 404 for a program that does not exist, and 400 without a program', async () => {
    await expect(
      service({ state: null }).routes.get('nope'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service().routes.get('  ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service().routes.get(7)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('answers 404, not 409, when the program went away under a change', async () => {
    const { routes, prisma } = service({ bumped: 0 });
    prisma.programState.findUnique.mockResolvedValue(null);
    await expect(
      routes.update('p', 'guest:1', { version: 3, previewVideo: true }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps an external source lifecycle and a guest state to a connection', () => {
    expect(externalOnline('connected')).toBe('connected');
    expect(externalOnline('degraded')).toBe('connected');
    expect(externalOnline('reconnecting')).toBe('reconnecting');
    for (const lifecycle of ['offline', 'waiting', 'revoked', 'unconfigured']) {
      expect(externalOnline(lifecycle)).toBe('offline');
    }
    expect(externalOnline(undefined)).toBe('unknown');
    expect(externalOnline(null)).toBe('unknown');
    for (const state of ['connected', 'reconnecting', 'offline'] as const)
      expect(guestOnline(state)).toBe(state);
    expect(guestOnline('joining')).toBe('unknown');
  });
});

describe('RoutesService routes and TAKE edges (gaulatti/alcantara#899)', () => {
  it('lists a routed source that is no longer a known guest or source, as unknown', async () => {
    const { routes, prisma } = service();
    prisma.sourceRoute.findMany.mockResolvedValue([
      {
        sourceKey: 'guest:5',
        previewVideo: true,
        previewAudio: false,
        programVideo: false,
        programAudio: false,
        audioFollowsVideo: false,
        updatedAt: new Date('2026-11-29T00:00:00Z'),
      },
    ]);
    const { sources } = await routes.get('p');
    expect(
      sources.find((source) => source.sourceKey === 'guest:5'),
    ).toMatchObject({
      online: 'unknown',
      route: { previewVideo: true, updatedAt: '2026-11-29T00:00:00.000Z' },
    });
  });

  it('TAKE of a listed source with no route yet writes it off Program', async () => {
    const { routes, prisma } = service();
    prisma.sourceRoute.upsert.mockImplementation(
      ({ create }: { create: Record<string, unknown> }) => ({
        ...create,
        previewVideo: false,
        previewAudio: false,
        audioFollowsVideo: false,
        updatedAt: new Date('2026-11-29T00:00:00Z'),
      }),
    );
    await routes.take('p', { version: 3, sourceKeys: ['guest:4'] });
    expect(prisma.sourceRoute.upsert).toHaveBeenCalledWith({
      where: { programId_sourceKey: { programId: 'p', sourceKey: 'guest:4' } },
      create: {
        programId: 'p',
        sourceKey: 'guest:4',
        programVideo: false,
        programAudio: false,
      },
      update: { programVideo: false, programAudio: false },
    });
  });
});

describe('RoutesService design metadata under unresolved imports', () => {
  it('records Object for each dependency when its module is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('../prisma.service', () => ({}));
      jest.doMock('../program/program.service', () => ({}));
      jest.doMock('../webrtc/webrtc.service', () => ({}));
      jest.doMock('../observability/managed-metrics.service', () => ({}));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { RoutesService: Isolated } = require('./routes.service');
      expect(Reflect.getMetadata('design:paramtypes', Isolated)).toEqual([
        Object,
        Object,
        Object,
        Object,
        Object,
      ]);
    });
  });
});

describe('RoutesService audio buses (gaulatti/alcantara#903)', () => {
  it('counts the routed sources on each bus at start, from 0', async () => {
    const { routes, prisma, metrics } = service();
    expect(await gauge(metrics)).toEqual([
      'alcantara_audio_bus_sources{bus="program"} 0',
      'alcantara_audio_bus_sources{bus="preview"} 0',
    ]);
    prisma.sourceRoute.count.mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    await routes.onModuleInit();
    expect(prisma.sourceRoute.count).toHaveBeenCalledWith({
      where: { programAudio: true },
    });
    expect(prisma.sourceRoute.count).toHaveBeenCalledWith({
      where: { previewAudio: true },
    });
    expect(await gauge(metrics)).toEqual([
      'alcantara_audio_bus_sources{bus="program"} 2',
      'alcantara_audio_bus_sources{bus="preview"} 5',
    ]);
  });

  it('recounts and tells the on-air streams on every change, and keeps the last count when it cannot read', async () => {
    const { routes, prisma, webrtc, metrics } = service();
    prisma.sourceRoute.upsert.mockImplementation(
      ({ create }: { create: Record<string, unknown> }) => ({
        ...create,
        previewVideo: false,
        previewAudio: false,
        audioFollowsVideo: false,
        updatedAt: new Date('2026-11-29T00:00:00Z'),
      }),
    );
    prisma.sourceRoute.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await routes.take('p', { version: 3, sourceKeys: ['guest:4'] });
    expect(webrtc.onAirChanged).toHaveBeenCalledWith('p');
    expect(await gauge(metrics)).toContain(
      'alcantara_audio_bus_sources{bus="program"} 1',
    );

    prisma.sourceRoute.count.mockRejectedValue(new Error('database away'));
    await expect(
      routes.take('p', { version: 3, sourceKeys: ['guest:4'] }),
    ).resolves.toMatchObject({ programId: 'p' });
    expect(await gauge(metrics)).toContain(
      'alcantara_audio_bus_sources{bus="program"} 1',
    );
  });
});
