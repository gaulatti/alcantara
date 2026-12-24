import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MediaChainService } from './media-chain.service';

const row = {
  programId: 'modoitaliano.tv',
  renderService: 'alana',
  renderUrl: 'https://alana.example',
  distributeUrl: 'https://croccante.example',
  deliverUrl: 'https://copacabana.example',
  externalTargets: [
    {
      id: 'youtube',
      url: 'rtmps://a.rtmp.youtube.com/live2',
      keyRef: { secretId: 's', field: 'f' },
    },
  ],
  leaseSeconds: 90,
};

const chain = {
  renderService: 'alana',
  renderUrl: 'https://alana.example',
  distributeUrl: 'https://croccante.example',
  deliverUrl: 'https://copacabana.example',
  externalTargets: [
    {
      id: 'youtube',
      url: 'rtmps://a.rtmp.youtube.com/live2',
      keyRef: { secretId: 's', field: 'f' },
    },
  ],
  leaseSeconds: 90,
};

function setup(options: { row?: unknown; program?: unknown } = {}) {
  const prisma = {
    mediaChain: {
      findUnique: jest.fn().mockResolvedValue(options.row ?? null),
      upsert: jest.fn((args: { create: object }) =>
        Promise.resolve({
          ...row,
          ...args.create,
        }),
      ),
    },
    program: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          options.program === undefined
            ? { programId: 'modoitaliano.tv' }
            : options.program,
        ),
    },
  };
  return { prisma, service: new MediaChainService(prisma as never) };
}

describe('MediaChainService (alcantara#946-2)', () => {
  it('reads the stored chain of a program', async () => {
    const { prisma, service } = setup({ row });
    await expect(service.get('modoitaliano.tv')).resolves.toEqual(chain);
    expect(prisma.mediaChain.findUnique).toHaveBeenCalledWith({
      where: { programId: 'modoitaliano.tv' },
    });
  });

  it('reads a program with no stored chain as the empty chain', async () => {
    const { service } = setup();
    await expect(service.get('quiet.tv')).resolves.toEqual({
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      deliverUrl: null,
      externalTargets: [],
      leaseSeconds: 90,
    });
  });

  it('refuses a program id that breaks the rule, before any read', async () => {
    const { prisma, service } = setup();
    await expect(service.get('bad/id')).rejects.toThrow(BadRequestException);
    await expect(service.put('   ', {})).rejects.toThrow(BadRequestException);
    expect(prisma.mediaChain.findUnique).not.toHaveBeenCalled();
  });

  it('validates before it looks the program up, and writes only a valid chain', async () => {
    const { prisma, service } = setup();
    await expect(
      service.put('modoitaliano.tv', {
        renderService: 'alana',
        renderUrl: 'https://alana.example',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.program.findUnique).not.toHaveBeenCalled();
    expect(prisma.mediaChain.upsert).not.toHaveBeenCalled();
  });

  it('refuses a chain on a program that does not exist', async () => {
    const { prisma, service } = setup({ program: null });
    await expect(
      service.put('nope', { deliverUrl: 'https://copacabana.example' }),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.mediaChain.upsert).not.toHaveBeenCalled();
  });

  it('stores the whole chain, with its targets as references, and returns it', async () => {
    const { prisma, service } = setup();
    const stored = await service.put('modoitaliano.tv', {
      renderService: 'alana',
      renderUrl: 'https://alana.example',
      distributeUrl: 'https://croccante.example',
      deliverUrl: 'https://copacabana.example',
      externalTargets: [
        {
          id: 'youtube',
          url: 'rtmps://a.rtmp.youtube.com/live2',
          keyRef: { secretId: 's', field: 'f' },
        },
      ],
    });
    expect(prisma.mediaChain.upsert).toHaveBeenCalledWith({
      where: { programId: 'modoitaliano.tv' },
      create: { programId: 'modoitaliano.tv', ...chain },
      update: chain,
    });
    expect(stored).toEqual(chain);
  });
});

describe('MediaChainService broadcast opt-in (owner, 2026-12-24)', () => {
  it('reads a program with no chain row as not broadcasting', async () => {
    const { service } = setup();
    await expect(service.getBroadcast('fifthbell')).resolves.toBe(false);
  });

  it('turns broadcasting on, creating an empty chain row for the defaults to fill', async () => {
    const { prisma, service } = setup();
    await expect(
      service.setBroadcast('fifthbell', { enabled: true }),
    ).resolves.toBe(true);
    expect(prisma.mediaChain.upsert).toHaveBeenCalledWith({
      where: { programId: 'fifthbell' },
      create: { programId: 'fifthbell', broadcast: true },
      update: { broadcast: true },
      select: { broadcast: true },
    });
  });

  it('refuses anything but a boolean, and an unknown program', async () => {
    const { service } = setup();
    await expect(
      service.setBroadcast('fifthbell', { enabled: 'yes' }),
    ).rejects.toThrow('enabled must be true or false');
    await expect(service.setBroadcast('fifthbell', null)).rejects.toThrow();
    const missing = setup({ program: null });
    await expect(
      missing.service.setBroadcast('nope', { enabled: true }),
    ).rejects.toThrow('Program not found');
  });
});
