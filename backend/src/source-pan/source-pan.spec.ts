import { BadRequestException } from '@nestjs/common';
import { parsePan, parseSourceKey } from './source-pan.contract';
import { SourcePanController } from './source-pan.controller';
import { SourcePanService } from './source-pan.service';

const UUID = '3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b';

describe('source pan contract', () => {
  it.each([
    ['guest:1', 'guest:1'],
    ['guest:6', 'guest:6'],
    [`external:${UUID}`, `external:${UUID}`],
  ])('accepts %s', (value, expected) => {
    expect(parseSourceKey(value)).toBe(expected);
  });

  it.each([
    'guest:0',
    'guest:7',
    'guest:01',
    'guest-lucia',
    `external:${UUID.toUpperCase()}`,
    42,
    null,
  ])('refuses %p', (value) => {
    expect(parseSourceKey(value)).toBeNull();
  });

  it.each([-1, 0, 0.25, 1])('accepts pan %p', (value) => {
    expect(parsePan(value)).toBe(value);
  });

  it.each([-1.01, 1.01, Number.NaN, Infinity, '0', null])(
    'refuses pan %p rather than clamping',
    (value) => {
      expect(parsePan(value)).toBeNull();
    },
  );
});

describe('SourcePanService', () => {
  function build() {
    const prisma = {
      sourcePan: {
        findMany: jest.fn(() =>
          Promise.resolve([
            {
              sourceKey: 'guest:2',
              pan: -0.5,
              updatedAt: new Date('2026-11-28T10:00:00Z'),
            },
          ]),
        ),
        upsert: jest.fn(({ create }: { create: { pan: number } }) =>
          Promise.resolve({
            pan: create.pan,
            updatedAt: new Date('2026-11-28T10:01:00Z'),
          }),
        ),
      },
    };
    const programs = { broadcastUpdate: jest.fn() };
    return {
      service: new SourcePanService(prisma as never, programs as never),
      prisma,
      programs,
    };
  }

  it('lists stored pans for one program, scoped by programId', async () => {
    const { service, prisma } = build();
    const result = await service.list('show-1');
    expect(prisma.sourcePan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { programId: 'show-1' } }),
    );
    expect(result).toEqual({
      programId: 'show-1',
      pans: [
        {
          sourceKey: 'guest:2',
          pan: -0.5,
          updatedAt: '2026-11-28T10:00:00.000Z',
        },
      ],
    });
  });

  it('stores a valid pan under the program and source key', async () => {
    const { service, prisma } = build();
    const saved = await service.set('show-1', 'guest:3', 0.75);
    expect(prisma.sourcePan.upsert).toHaveBeenCalledWith({
      where: {
        programId_sourceKey: { programId: 'show-1', sourceKey: 'guest:3' },
      },
      create: { programId: 'show-1', sourceKey: 'guest:3', pan: 0.75 },
      update: { pan: 0.75 },
    });
    expect(saved).toEqual({
      sourceKey: 'guest:3',
      pan: 0.75,
      updatedAt: '2026-11-28T10:01:00.000Z',
    });
  });

  it('refuses an unknown source key without writing', async () => {
    const { service, prisma } = build();
    await expect(service.set('show-1', 'guest:9', 0)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.sourcePan.upsert).not.toHaveBeenCalled();
  });

  it("tells the program's streams every stored position after a change", async () => {
    const { service, programs } = build();
    await service.set('show-1', 'guest:2', -0.5);
    expect(programs.broadcastUpdate).toHaveBeenCalledWith('show-1', {
      type: 'pans_changed',
      programId: 'show-1',
      pans: [{ sourceKey: 'guest:2', pan: -0.5 }],
    });
  });

  it('refuses an out-of-range pan without writing', async () => {
    const { service, prisma, programs } = build();
    await expect(service.set('show-1', 'guest:1', 1.5)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.sourcePan.upsert).not.toHaveBeenCalled();
    expect(programs.broadcastUpdate).not.toHaveBeenCalled();
  });
  it("stores and lists an external source's pan under its external key (#896 part 5)", async () => {
    const prisma = {
      sourcePan: {
        findMany: jest.fn(() =>
          Promise.resolve([
            {
              sourceKey: `external:${UUID}`,
              pan: 0.5,
              updatedAt: new Date('2026-11-29T10:00:00Z'),
            },
          ]),
        ),
        upsert: jest.fn(({ create }: { create: { pan: number } }) =>
          Promise.resolve({
            pan: create.pan,
            updatedAt: new Date('2026-11-29T10:01:00Z'),
          }),
        ),
      },
    };
    const service = new SourcePanService(
      prisma as never,
      {
        broadcastUpdate: jest.fn(),
      } as never,
    );
    await expect(
      service.set('show-1', `external:${UUID}`, 0.5),
    ).resolves.toMatchObject({
      sourceKey: `external:${UUID}`,
      pan: 0.5,
    });
    expect(prisma.sourcePan.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          programId_sourceKey: {
            programId: 'show-1',
            sourceKey: `external:${UUID}`,
          },
        },
      }),
    );
    await expect(service.list('show-1')).resolves.toMatchObject({
      pans: [{ sourceKey: `external:${UUID}`, pan: 0.5 }],
    });
  });
});

describe('source pan routes', () => {
  it('hands the program, key and pan to the service, and a missing body as no pan', () => {
    const service = { list: jest.fn(), set: jest.fn() };
    const controller = new SourcePanController(service as never);
    void controller.list('show-1');
    void controller.set('show-1', 'guest:1', { pan: -1 });
    void controller.set('show-1', 'guest:1', undefined as never);
    expect(service.list).toHaveBeenCalledWith('show-1');
    expect(service.set.mock.calls).toEqual([
      ['show-1', 'guest:1', -1],
      ['show-1', 'guest:1', undefined],
    ]);
  });

  it('refuses a request with no body, writing nothing', async () => {
    const upsert = jest.fn();
    const controller = new SourcePanController(
      new SourcePanService({ sourcePan: { upsert } } as never, {} as never),
    );
    await expect(
      controller.set('show-1', 'guest:1', undefined as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });
});
