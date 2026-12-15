import { noRecorder } from '../operator-change/operator-change-recorder.testing';
import { RadioMetricsService } from '../radio/radio-metrics.service';
import { FlightService } from './flight.service';
import {
  FIXED_START_MAX_HOURS,
  fixedStartWindowRefusal,
} from './fixed-start-window';

// #788 (MCP parity, item 4): the desk's fixed-start window (D3) on the save path the console and MCP share.
// Prisma is a stand-in here; the same save path against PostgreSQL is in fixed-start-window.db.spec.ts.

describe('fixedStartWindowRefusal', () => {
  const start = new Date('2099-01-01T07:10:00.000Z');
  const next = new Date('2099-01-01T07:30:00.000Z');

  it('accepts fixed starts inside the block, before the next one and within the bound', () => {
    expect(FIXED_START_MAX_HOURS).toBe(6);
    expect(
      fixedStartWindowRefusal(
        [{ clockOffsetSeconds: 0 }, {}, { clockOffsetSeconds: 1199 }],
        start,
        next,
      ),
    ).toBeNull();
    expect(
      fixedStartWindowRefusal([{ clockOffsetSeconds: 21_599 }], start, null),
    ).toBeNull();
  });

  it('refuses a fixed start 6 hours or more after the block start, and one at or after the next block', () => {
    expect(
      fixedStartWindowRefusal([{ clockOffsetSeconds: 21_600 }], start, null),
    ).toBe(
      'A fixed start at +360:00 is more than 6 hours after this block starts at 2099-01-01T07:10:00.000Z.',
    );
    expect(
      fixedStartWindowRefusal([{ clockOffsetSeconds: 1200 }], start, next),
    ).toBe(
      'A fixed start at +20:00 is after the next block starts at 2099-01-01T07:30:00.000Z.',
    );
  });
});

describe('the fixed-start window before a save, on a stand-in client', () => {
  const at = (time: string) => `2099-03-04T${time}:00.000Z`;
  const song = (id: string, clockOffsetSeconds?: number) => ({
    id,
    kind: 'stopSong',
    ...(clockOffsetSeconds === undefined ? {} : { clockOffsetSeconds }),
  });
  const tooFar = /is more than 6 hours after this block starts/;
  // Program state 1 holds an older block at 12:00 (id 5) with a cue past the bound, and a next block at 14:00 (id 6).
  const sequences = [
    {
      id: 5,
      programStateId: 1,
      scheduledAt: new Date(at('12:00')),
      items: [song('o', 0), song('p', 30_000)],
    },
    {
      id: 6,
      programStateId: 1,
      scheduledAt: new Date(at('14:00')),
      items: [song('n', 0)],
    },
  ];
  const build = () => {
    const prisma = {
      programState: {
        findUnique: jest.fn(({ where }: { where: { programId: string } }) =>
          Promise.resolve(where.programId === 'main' ? { id: 1 } : null),
        ),
      },
      flightSequence: {
        findFirst: jest.fn(
          ({ where }: { where: { id: number; programStateId: number } }) =>
            Promise.resolve(
              sequences.find(
                (one) =>
                  one.id === where.id &&
                  one.programStateId === where.programStateId,
              ) ?? null,
            ),
        ),
        findMany: jest.fn(
          ({
            where,
          }: {
            where: {
              programStateId: number;
              scheduledAt: { gt: Date };
              id?: { not: number };
            };
          }) =>
            Promise.resolve(
              sequences
                .filter(
                  (one) =>
                    one.programStateId === where.programStateId &&
                    one.scheduledAt > where.scheduledAt.gt &&
                    one.id !== where.id?.not,
                )
                .sort((a, b) => +a.scheduledAt - +b.scheduledAt)
                .slice(0, 1),
            ),
        ),
      },
    };
    const service = new FlightService(
      prisma as never,
      { broadcastUpdate: jest.fn() } as never,
      new RadioMetricsService(),
      noRecorder(),
      { teamId: 0 } as never,
    );
    return { prisma, service };
  };

  it('reads nothing when neither the cues nor the start change', async () => {
    const { prisma, service } = build();
    await expect(service.fixedStartWindowProblem('main', 5, {})).resolves.toBe(
      null,
    );
    expect(prisma.programState.findUnique).not.toHaveBeenCalled();
  });

  it('says why a new block would be refused, against the bound and the next block', async () => {
    const { prisma, service } = build();
    await expect(
      service.fixedStartWindowProblem('main', null, {
        scheduledAt: at('15:00'),
        items: [song('a', 0), song('b', 30_000)],
      }),
    ).resolves.toMatch(tooFar);
    await expect(
      service.fixedStartWindowProblem('main', null, {
        scheduledAt: at('13:50'),
        items: [song('a', 0), song('b', 1200)],
      }),
    ).resolves.toBe(
      `A fixed start at +20:00 is after the next block starts at ${at('14:00')}.`,
    );
    expect(prisma.flightSequence.findFirst).not.toHaveBeenCalled();
    expect(prisma.flightSequence.findMany).toHaveBeenLastCalledWith({
      where: { programStateId: 1, scheduledAt: { gt: new Date(at('13:50')) } },
      select: { id: true, scheduledAt: true },
      orderBy: { scheduledAt: 'asc' },
      take: 1,
    });
  });

  it('judges stored cues against a new start, and a stored start against new cues, never the block against itself', async () => {
    const { prisma, service } = build();
    await expect(
      service.fixedStartWindowProblem('main', 5, { scheduledAt: at('13:00') }),
    ).resolves.toMatch(tooFar);
    await expect(
      service.fixedStartWindowProblem('main', 5, {
        items: [song('a', 0), song('b', 30_000)],
      }),
    ).resolves.toMatch(tooFar);
    await expect(
      service.fixedStartWindowProblem('main', 6, {
        items: [song('n', 0), song('m', 21_599)],
      }),
    ).resolves.toBeNull();
    expect(prisma.flightSequence.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          programStateId: 1,
          scheduledAt: { gt: new Date(at('14:00')) },
          id: { not: 6 },
        },
      }),
    );
    expect(prisma.flightSequence.findFirst).toHaveBeenCalledWith({
      where: { id: 5, programStateId: 1 },
      select: { items: true, scheduledAt: true },
    });
  });

  it('has no window for an unscheduled block, nor for one that is not there', async () => {
    const { prisma, service } = build();
    const items = [song('a', 0), song('b', 30_000)];
    await expect(
      service.fixedStartWindowProblem('main', null, { items }),
    ).resolves.toBeNull();
    await expect(
      service.fixedStartWindowProblem('main', 5, { scheduledAt: null, items }),
    ).resolves.toBeNull();
    await expect(
      service.fixedStartWindowProblem('main', 2_000_000_000, { items }),
    ).resolves.toBeNull();
    expect(prisma.flightSequence.findMany).not.toHaveBeenCalled();
  });

  it('refuses a program that is not there', async () => {
    const { service } = build();
    await expect(
      service.fixedStartWindowProblem('elsewhere', null, { items: [] }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
