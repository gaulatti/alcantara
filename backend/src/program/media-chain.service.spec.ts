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

  describe('where a program streams to', () => {
    const youtube = {
      id: 'youtube',
      displayName: 'YouTube',
      service: 'youtube',
      ingestUrl: 'rtmps://a.rtmps.youtube.com:443/live2',
      secretId: 'arn:secret:alcantara/destinations/1/youtube',
      retiredAt: null,
    };
    const twitch = {
      id: 'twitch',
      displayName: 'Twitch',
      service: 'twitch',
      ingestUrl: 'rtmps://ingest.global-contribute.live-video.net:443/app',
      secretId: 'arn:secret:alcantara/destinations/1/twitch',
      retiredAt: null,
    };
    const byHand = { ...youtube, id: 'legacy', service: null, ingestUrl: null };

    function targets(options: { row?: unknown; destination?: unknown } = {}) {
      const made = setup({ row: options.row });
      const prisma = made.prisma as typeof made.prisma & {
        broadcastDestination: { findMany: jest.Mock; findUnique: jest.Mock };
      };
      prisma.broadcastDestination = {
        findMany: jest.fn().mockResolvedValue([youtube, twitch, byHand]),
        findUnique: jest
          .fn()
          .mockResolvedValue(
            options.destination === undefined ? twitch : options.destination,
          ),
      };
      return { prisma, service: made.service };
    }

    it('lists the saved destinations that have an address, with the ones this program streams to', async () => {
      const { service } = targets({ row });
      expect(await service.listStreamTargets('modoitaliano.tv')).toEqual([
        {
          id: 'youtube',
          displayName: 'YouTube',
          service: 'youtube',
          enabled: true,
        },
        {
          id: 'twitch',
          displayName: 'Twitch',
          service: 'twitch',
          enabled: false,
        },
      ]);
    });

    it('switching one on adds its address and a reference to its key, and keeps the others', async () => {
      const { prisma, service } = targets({ row });
      await service.setStreamTarget('modoitaliano.tv', 'twitch', {
        enabled: true,
      });
      const written = prisma.mediaChain.upsert.mock.calls[0][0] as unknown as {
        update: { externalTargets: unknown[] };
      };
      expect(written.update).toEqual({
        externalTargets: [
          row.externalTargets[0],
          {
            id: 'twitch',
            url: twitch.ingestUrl,
            keyRef: { secretId: twitch.secretId, field: 'streamKey' },
          },
        ],
      });
      expect(JSON.stringify(written)).not.toContain('renderUrl');
    });

    it('switching one off removes only that one', async () => {
      const { prisma, service } = targets({ row });
      await service.setStreamTarget('modoitaliano.tv', 'youtube', {
        enabled: false,
      });
      expect(
        (
          prisma.mediaChain.upsert.mock.calls[0][0] as unknown as {
            update: object;
          }
        ).update,
      ).toEqual({
        externalTargets: [],
      });
      expect(prisma.broadcastDestination.findUnique).not.toHaveBeenCalled();
    });

    it('refuses a retired, unknown or address-less destination, and a body without enabled', async () => {
      await expect(
        targets({ destination: null }).service.setStreamTarget(
          'modoitaliano.tv',
          'x',
          { enabled: true },
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        targets({
          destination: { ...twitch, retiredAt: new Date() },
        }).service.setStreamTarget('modoitaliano.tv', 'twitch', {
          enabled: true,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        targets({ destination: byHand }).service.setStreamTarget(
          'modoitaliano.tv',
          'legacy',
          { enabled: true },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        targets().service.setStreamTarget('modoitaliano.tv', 'twitch', {}),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("offers and switches only the caller's team's destinations", async () => {
      const { prisma, service } = targets({
        destination: { ...twitch, teamId: 2 },
      });
      await service.listStreamTargets('modoitaliano.tv', 1);
      expect(prisma.broadcastDestination.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { retiredAt: null, teamId: 1 } }),
      );
      await expect(
        service.setStreamTarget(
          'modoitaliano.tv',
          'twitch',
          { enabled: true },
          1,
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
