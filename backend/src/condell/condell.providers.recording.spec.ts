import { ConfigService } from '@nestjs/config';
import { CondellRecorder } from './condell-recorder';
import {
  MediaChainRecorderStore,
  NO_CHAIN_DEFAULTS,
  ProgramOnAirSource,
  createCondell,
} from './condell.providers';

// croccante#68: where the wanted recording is kept, and how it reaches the orders.

describe('MediaChainRecorderStore', () => {
  const prismaWith = (row: unknown) => {
    const findUnique = jest.fn(() => Promise.resolve(row));
    const updateMany = jest.fn(() => Promise.resolve({ count: 1 }));
    return {
      prisma: { mediaChain: { findUnique, updateMany } },
      findUnique,
      updateMany,
    };
  };

  it('reads the distribute endpoint (the default when the row has none) and the wanted recording', async () => {
    const { prisma, findUnique } = prismaWith({
      broadcast: true,
      distributeUrl: null,
      recordingId: 'rec-1',
    });
    const store = new MediaChainRecorderStore(prisma as never, {
      ...NO_CHAIN_DEFAULTS,
      distributeUrl: 'https://croccante.example',
    });
    await expect(store.read('fifthbell')).resolves.toEqual({
      distributeUrl: 'https://croccante.example',
      recordingId: 'rec-1',
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: { programId: 'fifthbell' },
      select: { broadcast: true, distributeUrl: true, recordingId: true },
    });
  });

  it('has nothing for a program with no chain or one that does not broadcast', async () => {
    await expect(
      new MediaChainRecorderStore(prismaWith(null).prisma as never).read('a'),
    ).resolves.toBeNull();
    await expect(
      new MediaChainRecorderStore(
        prismaWith({
          broadcast: false,
          distributeUrl: 'https://c.example',
          recordingId: null,
        }).prisma as never,
      ).read('a'),
    ).resolves.toBeNull();
  });

  it('writes and clears the wanted recording on the program row only', async () => {
    const { prisma, updateMany } = prismaWith(null);
    const store = new MediaChainRecorderStore(prisma as never);
    await store.write('fifthbell', 'rec-1');
    await store.write('fifthbell', null);
    expect(updateMany.mock.calls).toEqual([
      [{ where: { programId: 'fifthbell' }, data: { recordingId: 'rec-1' } }],
      [{ where: { programId: 'fifthbell' }, data: { recordingId: null } }],
    ]);
  });
});

describe('ProgramOnAirSource: the wanted recording', () => {
  const chainRow = (programId: string, recordingId: unknown) => ({
    programId,
    renderService: null,
    renderUrl: null,
    distributeUrl: 'https://croccante.example',
    deliverUrl: 'https://copacabana.example',
    externalTargets: [],
    leaseSeconds: 90,
    broadcast: true,
    slate: {},
    recordingId,
  });

  it('carries a valid recording id to the plan and drops anything else', async () => {
    const states = ['a', 'b', 'c'].map((programId) => ({
      programId,
      type: 'tv',
      templateUrl: null,
      templateManifest: null,
      templateVerifiedAt: null,
    }));
    const prisma = {
      flightSequence: { findMany: jest.fn(() => Promise.resolve([])) },
      programState: { findMany: jest.fn(() => Promise.resolve(states)) },
      mediaChain: {
        findMany: jest.fn(() =>
          Promise.resolve([
            chainRow('a', 'rec-1'),
            chainRow('b', null),
            chainRow('c', 'not a label'),
          ]),
        ),
      },
    };
    const programs = await new ProgramOnAirSource(prisma as never).list();
    expect(programs.map((program) => program.recordingId)).toEqual([
      'rec-1',
      undefined,
      undefined,
    ]);
    expect('recordingId' in programs[1]).toBe(false);
  });
});

describe('createCondell', () => {
  const config = (values: Record<string, string>) => new ConfigService(values);
  const prisma = {
    mediaChain: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          broadcast: true,
          distributeUrl: null,
          recordingId: null,
        }),
      ),
    },
  };

  it('builds the recorder beside the reconciler, off while the reconciler is off', async () => {
    const read = jest.fn();
    const off = createCondell(config({}), prisma as never, read);
    expect(off.recorder).toBeInstanceOf(CondellRecorder);
    await expect(off.recorder.target('fifthbell')).resolves.toBeNull();
    expect(prisma.mediaChain.findUnique).not.toHaveBeenCalled();

    const on = createCondell(
      config({ CONDELL_RECONCILER_ENABLED: 'true' }),
      prisma as never,
      read,
    );
    // On, and the program's chain has no distribute endpoint: still the legacy recorder, and no network call.
    await expect(on.recorder.target('fifthbell')).resolves.toBeNull();
    expect(prisma.mediaChain.findUnique).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
});
