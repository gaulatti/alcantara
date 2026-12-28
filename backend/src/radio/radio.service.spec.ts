jest.mock('../prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

import { BadRequestException } from '@nestjs/common';
import { instantGainDb, RadioService } from './radio.service';
import { createHash } from 'node:crypto';
import { RadioMetricsService } from './radio-metrics.service';
import { PalazzoMachineError } from './palazzo-machine.client';

/** The argument of a settings `update` call; the mock echoes its fields. */
type Update = { update: object };
/** The argument of a settings `update` by id; the mock merges its data. */
type Data = { data: object };
/** The argument of a settings upsert; tests read both halves back. */
type Upsert = { create: object; update: object };

describe('RadioService settings', () => {
  it('permits loopback listener fixtures locally and refuses them in production', async () => {
    const previousEnvironment = process.env.NODE_ENV;
    const prisma = {
      programState: { findUnique: jest.fn().mockResolvedValue({ id: 10 }) },
      radioSettings: {
        upsert: jest
          .fn()
          .mockImplementation(({ update }: Update) => Promise.resolve(update)),
      },
    };
    const service = new RadioService(
      prisma as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    try {
      process.env.NODE_ENV = 'test';
      await expect(
        service.updateRadioSettings('radio', {
          listenerUrl: 'http://localhost:5177/fixture.ogg',
        }),
      ).resolves.toMatchObject({
        listenerUrl: 'http://localhost:5177/fixture.ogg',
      });
      process.env.NODE_ENV = 'production';
      await expect(
        service.updateRadioSettings('radio', {
          listenerUrl: 'http://localhost:5177/fixture.ogg',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      if (previousEnvironment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnvironment;
    }
  });
  it('persists and clears listener URLs without altering existing playout settings and renders bounded outcomes', async () => {
    const settings: Record<string, unknown> = {
      palazzoUrl: 'http://palazzo:3100',
      enabled: true,
      bumperInterval: 3,
    };
    const prisma = {
      programState: {
        findUnique: jest.fn().mockImplementation(() =>
          Promise.resolve({
            id: 10,
            radioSettings: settings,
          }),
        ),
      },
      radioSettings: {
        upsert: jest
          .fn()
          .mockImplementation(({ update }: Update) =>
            Promise.resolve(Object.assign(settings, update)),
          ),
      },
    };
    const metrics = new RadioMetricsService();
    const service = new RadioService(
      prisma as never,
      {} as never,
      {} as never,
      metrics,
      {
        teamId: 0,
      } as never,
    );
    await service.updateRadioSettings('radio', {
      listenerUrl: 'https://radio.example/stream?format=mp3',
    });
    expect(await service.getRadioSettings('radio')).toMatchObject({
      listenerUrl: 'https://radio.example/stream?format=mp3',
      enabled: true,
      bumperInterval: 3,
    });
    await service.updateRadioSettings('radio', { listenerUrl: null });
    expect(settings.listenerUrl).toBeNull();
    await expect(
      service.updateRadioSettings('radio', {
        listenerUrl: 'javascript:alert(1)',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    prisma.radioSettings.upsert.mockRejectedValueOnce(
      new Error('database unavailable'),
    );
    await expect(
      service.updateRadioSettings('radio', {
        listenerUrl: 'https://radio.example/stream',
      }),
    ).rejects.toThrow('database unavailable');
    const rendered = metrics.render();
    expect(rendered).toContain(
      'alcantara_radio_listener_configuration_total{result="success"} 2',
    );
    expect(rendered).toContain(
      'alcantara_radio_listener_configuration_total{result="failure"} 2',
    );
    expect(rendered).not.toContain('radio.example');
  });

  it.each([
    'not-a-url',
    'https://user:password@radio.example/stream',
    'http://radio.example/stream',
    'https://radio.example/stream#fragment',
    12,
  ])(
    'rejects an invalid or credential-bearing listener URL %s before persistence',
    async (listenerUrl) => {
      const prisma = {
        programState: { findUnique: jest.fn().mockResolvedValue({ id: 10 }) },
        radioSettings: { upsert: jest.fn() },
      };
      const service = new RadioService(
        prisma as never,
        {} as never,
        {} as never,
        new RadioMetricsService(),
        { teamId: 0 } as never,
      );
      await expect(
        service.updateRadioSettings('radio', { listenerUrl } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.radioSettings.upsert).not.toHaveBeenCalled();
    },
  );
  it('persists every bumper field exposed by the radio console', async () => {
    const prisma = {
      programState: { findUnique: jest.fn().mockResolvedValue({ id: 10 }) },
      radioSettings: {
        upsert: jest.fn().mockImplementation(({ update }: Update) => update),
      },
    };
    const service = new RadioService(
      prisma as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );

    const result = await service.updateRadioSettings('palazzo', {
      bumperEnabled: true,
      bumperInterval: 3,
      bumperInstantIds: [8, 4, 8],
      bumperMode: 'random',
    });

    expect(result).toMatchObject({
      bumperEnabled: true,
      bumperInterval: 3,
      bumperInstantIds: [8, 4],
      bumperMode: 'random',
    });
  });

  it('routes every radio operation through the shared machine client', async () => {
    const prisma = {
      programState: {
        findUnique: jest.fn().mockResolvedValue({
          radioSettings: { palazzoUrl: 'http://palazzo:3100' },
        }),
      },
    };
    const palazzo = {
      playSong: jest.fn().mockResolvedValue({ playbackRequestId: 'song-1' }),
      stopSong: jest.fn().mockResolvedValue(undefined),
      playInstant: jest
        .fn()
        .mockResolvedValue({ playbackRequestId: 'instant-1' }),
      stopInstants: jest.fn().mockResolvedValue(undefined),
      updateMixer: jest.fn().mockResolvedValue({}),
      getPlaybackState: jest.fn().mockResolvedValue({
        liquidsoap: { running: true, connected: true },
        icecast: { connected: true },
      }),
    };
    const service = new RadioService(
      prisma as never,
      palazzo as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );

    await expect(
      service.playSong(
        'radio-1',
        'https://media.example/song.mp3',
        'Song',
        'Artist',
        'song-1',
      ),
    ).resolves.toMatchObject({ ok: true, playbackRequestId: 'song-1' });
    await service.stopSong('radio-1');
    await service.playInstant(
      'radio-1',
      'https://media.example/instant.mp3',
      0.5,
      'instant-1',
    );
    await service.stopAllInstants('radio-1');
    await service.updateMixer('radio-1', {
      mainVolume: 1,
      songVolume: 0.8,
      instantVolume: 0.7,
      songMuted: false,
      instantMuted: false,
    });
    await expect(service.getPalazzoStatus('radio-1')).resolves.toEqual({
      running: true,
      uptime: null,
    });

    expect(palazzo.playSong).toHaveBeenCalledWith(
      'http://palazzo:3100',
      'radio-1',
      expect.objectContaining({ playbackId: 'song-1' }),
    );
    expect(palazzo.stopSong).toHaveBeenCalled();
    expect(palazzo.playInstant).toHaveBeenCalledWith(
      'http://palazzo:3100',
      'radio-1',
      expect.objectContaining({ playbackId: 'instant-1' }),
    );
    expect(palazzo.stopInstants).toHaveBeenCalled();
    expect(palazzo.updateMixer).toHaveBeenCalled();
    expect(palazzo.getPlaybackState).toHaveBeenCalled();
  });

  // gaulatti/palazzo#64: the key comes from the instant row being played, and a route play names only an instant of
  // its own program's team with its own audio; anything else is a 400 and nothing is sent.
  function instantFixture(
    teamId: number | null = 3,
    mediaAssetAnalysis?: { findUnique: jest.Mock },
  ) {
    const instantRow = {
      id: 7,
      teamId,
      assetId: 'asset-9',
      audioUrl: 'https://media.example/i.mp3',
      updatedAt: new Date('2026-11-28T10:00:00.000Z'),
    };
    const prisma = {
      programState: {
        findUnique: jest.fn().mockResolvedValue({
          radioSettings: { palazzoUrl: 'http://palazzo:3100' },
        }),
      },
      program: { findUnique: jest.fn().mockResolvedValue({ teamId: 3 }) },
      instant: { findUnique: jest.fn().mockResolvedValue(instantRow) },
      ...(mediaAssetAnalysis && { mediaAssetAnalysis }),
    };
    const palazzo = {
      playInstant: jest.fn().mockResolvedValue({ playbackRequestId: 'r-7' }),
    };
    const service = new RadioService(
      prisma as never,
      palazzo as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    return { prisma, palazzo, service, instantRow };
  }

  it('keys the instant being played by its content key, without looking it up again', async () => {
    const { prisma, palazzo, service, instantRow } = instantFixture();

    await service.playInstant(
      'radio-1',
      'https://media.example/i.mp3',
      0.5,
      'r-7',
      instantRow,
    );

    expect(prisma.instant.findUnique).not.toHaveBeenCalled();
    expect(palazzo.playInstant).toHaveBeenCalledWith(
      'http://palazzo:3100',
      'radio-1',
      expect.objectContaining({
        playbackId: 'r-7',
        contentKey: 'asset:asset-9:2026-11-28T10:00:00.000Z',
      }),
    );
  });

  // gaulatti/alcantara#961: the instant's measured loudness sets gainDb in -24..0; volume is untouched.
  describe('the instant loudness gain (gaulatti/alcantara#921)', () => {
    const URL = 'https://media.example/i.mp3';

    async function playCommand(
      fixture: ReturnType<typeof instantFixture>,
      volume: number | undefined = 0.5,
    ): Promise<Record<string, unknown>> {
      await fixture.service.playInstant(
        'radio-1',
        URL,
        volume,
        'r-7',
        fixture.instantRow,
      );
      return fixture.palazzo.playInstant.mock.calls.at(-1)?.[2] as Record<
        string,
        unknown
      >;
    }

    it('an analysis at -10 LUFS sends gainDb -6, reading the instant asset, and volume unchanged', async () => {
      const findUnique = jest
        .fn()
        .mockResolvedValue({ status: 'success', integratedLufs: -10 });
      const fixture = instantFixture(3, { findUnique });

      const command = await playCommand(fixture, 0.25);

      expect(findUnique).toHaveBeenCalledWith({
        where: { assetId: 'asset-9' },
      });
      expect(command).toMatchObject({
        playbackId: 'r-7',
        url: URL,
        volume: 0.25,
        gainDb: -6,
      });
    });

    it('an absent volume stays absent alongside the gain', async () => {
      const findUnique = jest
        .fn()
        .mockResolvedValue({ status: 'success', integratedLufs: -10 });
      const fixture = instantFixture(3, { findUnique });
      await fixture.service.playInstant(
        'radio-1',
        URL,
        undefined,
        'r-7',
        fixture.instantRow,
      );
      const command = fixture.palazzo.playInstant.mock.calls[0][2];
      expect(command.volume).toBeUndefined();
      expect(command.gainDb).toBe(-6);
    });

    it.each([
      [-30, 0],
      [-10, -6],
      [20, -24],
    ])(
      'instantGainDb(%d) is %d within -24 to 0 dB',
      async (integratedLufs, gainDb) => {
        expect(instantGainDb(integratedLufs)).toBe(gainDb);
        const findUnique = jest
          .fn()
          .mockResolvedValue({ status: 'success', integratedLufs });
        const command = await playCommand(instantFixture(3, { findUnique }));
        expect(command.gainDb).toBe(gainDb);
        expect(command.volume).toBe(0.5);
      },
    );

    it.each([
      [-40, 0],
      [-17, 0],
      [-16, 0],
      [8, -24],
      [7, -23],
      [10, -24],
    ])(
      'an analysis at %d LUFS sends gainDb %d, without changing volume',
      async (integratedLufs, gainDb) => {
        const findUnique = jest
          .fn()
          .mockResolvedValue({ status: 'success', integratedLufs });
        const command = await playCommand(
          instantFixture(3, { findUnique }),
          0.35,
        );
        expect(command.gainDb).toBe(gainDb);
        expect(command.volume).toBe(0.35);
      },
    );

    it.each([
      ['no analysis row', null],
      ['a pending analysis', { status: 'pending', integratedLufs: -10 }],
      ['a failed analysis', { status: 'failed', integratedLufs: -10 }],
      [
        'a null integrated loudness',
        { status: 'success', integratedLufs: null },
      ],
      [
        'a non-finite integrated loudness',
        { status: 'success', integratedLufs: Infinity },
      ],
    ])(
      '%s sends no gainDb key, and the play still goes ahead',
      async (_label, analysis) => {
        const findUnique = jest.fn().mockResolvedValue(analysis);
        const fixture = instantFixture(3, { findUnique });
        const command = await playCommand(fixture);
        expect(Object.keys(command)).not.toContain('gainDb');
        expect(command.volume).toBe(0.5);
        expect(fixture.palazzo.playInstant).toHaveBeenCalledTimes(1);
      },
    );

    it('a failed analysis lookup sends no gainDb key and does not stop the instant', async () => {
      const findUnique = jest.fn().mockRejectedValue(new Error('db down'));
      const fixture = instantFixture(3, { findUnique });
      const command = await playCommand(fixture);
      expect(Object.keys(command)).not.toContain('gainDb');
      expect(command.playbackId).toBe('r-7');
      expect(fixture.palazzo.playInstant).toHaveBeenCalledTimes(1);
    });

    it('an instant with no asset, or no instant row, looks nothing up and sends no gainDb key', async () => {
      const findUnique = jest
        .fn()
        .mockResolvedValue({ status: 'success', integratedLufs: -10 });
      const fixture = instantFixture(3, { findUnique });

      await fixture.service.playInstant('radio-1', URL, 0.5, 'r-7', {
        assetId: null,
        updatedAt: new Date('2026-11-28T10:00:00.000Z'),
      });
      await fixture.service.playInstant('radio-1', URL, 0.5, 'r-7');
      await fixture.service.playInstant('radio-1', URL, 0.5, 'r-7', null);

      expect(findUnique).not.toHaveBeenCalled();
      for (const [, , command] of fixture.palazzo.playInstant.mock.calls) {
        expect(Object.keys(command)).not.toContain('gainDb');
        expect(command.volume).toBe(0.5);
      }
    });
  });

  it('logs a bounded Palazzo refusal status and message without command content', async () => {
    const fixture = instantFixture();
    fixture.palazzo.playInstant.mockRejectedValue(
      new PalazzoMachineError(
        'rejected',
        400,
        'gainDb must be between -24 and 0',
      ),
    );
    const logger = (
      fixture.service as unknown as {
        logger: { error: (...args: unknown[]) => void };
      }
    ).logger;
    const log = jest.spyOn(logger, 'error').mockImplementation();
    await expect(
      fixture.service.playInstant(
        'radio-1',
        'https://media.example/i.mp3',
        0.5,
        'private-playback-id',
        fixture.instantRow,
      ),
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('supported range'),
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'palazzo.machine.failed',
        operation: 'playInstant',
        reason: 'rejected',
        status: 400,
        message: 'gainDb must be between -24 and 0',
      }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-playback-id');
  });

  it('logs the validation check when Palazzo is not sent a request', async () => {
    const fixture = instantFixture();
    fixture.palazzo.playInstant.mockRejectedValue(
      new PalazzoMachineError('rejected', undefined, undefined, 'gainDb_range'),
    );
    const logger = (
      fixture.service as unknown as {
        logger: { error: (...args: unknown[]) => void };
      }
    ).logger;
    const log = jest.spyOn(logger, 'error').mockImplementation();
    await expect(
      fixture.service.playInstant(
        'radio-1',
        'https://media.example/i.mp3',
        0.5,
        'r-7',
        fixture.instantRow,
      ),
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('supported range'),
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ check: 'gainDb_range' }),
    );
  });

  it('shows fixed readiness guidance when Palazzo returns a 400 readiness refusal', async () => {
    const fixture = instantFixture();
    fixture.palazzo.playInstant.mockRejectedValue(
      new PalazzoMachineError('rejected', 400, 'Palazzo is not ready'),
    );

    await expect(
      fixture.service.playInstant(
        'radio-1',
        'https://media.example/i.mp3',
        0.5,
        'r-7',
        fixture.instantRow,
      ),
    ).rejects.toMatchObject({
      message:
        'Palazzo is not ready to play the instant. Wait for it to be ready, then try again.',
    });
  });

  it('a route play names an instant of its program with its own audio, and returns that instant', async () => {
    const { service, instantRow } = instantFixture();
    await expect(
      service.instantForRoutePlay('radio-1', 7, instantRow.audioUrl),
    ).resolves.toEqual(instantRow);
  });

  it('reads through the program team scoped client when the station has a team', async () => {
    const { prisma, instantRow } = instantFixture();
    const scoped = { instant: { findUnique: jest.fn() } };
    scoped.instant.findUnique.mockResolvedValue(instantRow);
    const $extends = jest.fn().mockReturnValue(scoped);
    const station = new RadioService(
      { ...prisma, $extends } as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 3 } as never,
    );
    await expect(
      station.instantForRoutePlay('radio-1', 7, instantRow.audioUrl),
    ).resolves.toEqual(instantRow);
    expect($extends).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'team-3' }),
    );
    expect(prisma.instant.findUnique).not.toHaveBeenCalled();
  });

  it('a program with no team reads unscoped and takes only an instant with no team', async () => {
    const { prisma, instantRow } = instantFixture(null);
    prisma.program.findUnique.mockResolvedValue({ teamId: null });
    const $extends = jest.fn();
    const station = new RadioService(
      { ...prisma, $extends } as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 3 } as never,
    );
    await expect(
      station.instantForRoutePlay('radio-1', 7, instantRow.audioUrl),
    ).resolves.toEqual(instantRow);
    expect($extends).not.toHaveBeenCalled();
    prisma.instant.findUnique.mockResolvedValue({ ...instantRow, teamId: 3 });
    await expect(
      station.instantForRoutePlay('radio-1', 7, instantRow.audioUrl),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('a route play with a bad instant id is a 400 and never a 500, and sends nothing', async () => {
    const { prisma, palazzo, service } = instantFixture();
    for (const instantId of [0, -1, 1.5, '7', undefined, null, Number.NaN]) {
      await expect(
        service.instantForRoutePlay(
          'radio-1',
          instantId,
          'https://media.example/i.mp3',
        ),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(prisma.instant.findUnique).not.toHaveBeenCalled();
    expect(palazzo.playInstant).not.toHaveBeenCalled();
  });

  it('a route play of an instant that is not found, or of another team, is a 400', async () => {
    const missing = instantFixture();
    missing.prisma.instant.findUnique.mockResolvedValue(null);
    await expect(
      missing.service.instantForRoutePlay(
        'radio-1',
        99,
        'https://media.example/i.mp3',
      ),
    ).rejects.toMatchObject({ status: 400 });

    const otherTeam = instantFixture();
    otherTeam.prisma.instant.findUnique.mockResolvedValue({
      ...otherTeam.instantRow,
      teamId: 9,
    });
    await expect(
      otherTeam.service.instantForRoutePlay(
        'radio-1',
        7,
        'https://media.example/i.mp3',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("a route play whose audio is not the instant's own audio is a 400", async () => {
    const { palazzo, service } = instantFixture();
    await expect(
      service.instantForRoutePlay(
        'radio-1',
        7,
        'https://media.example/other.mp3',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(palazzo.playInstant).not.toHaveBeenCalled();
  });

  it('rejects an invalid bumper interval', async () => {
    const prisma = {
      programState: { findUnique: jest.fn().mockResolvedValue({ id: 10 }) },
      radioSettings: { upsert: jest.fn() },
    };
    const service = new RadioService(
      prisma as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    await expect(
      service.updateRadioSettings('palazzo', { bumperInterval: 0 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

// alcantara#875: a show with no radio settings starts from a blank form, and saving it must work.
describe('RadioService settings from a blank form', () => {
  const build = () => {
    const upsert = jest
      .fn<Promise<object>, [Upsert]>()
      .mockImplementation(({ create }) => Promise.resolve(create));
    const prisma = {
      programState: { findUnique: jest.fn().mockResolvedValue({ id: 10 }) },
      radioSettings: { upsert },
    };
    const palazzo = {
      validateBaseUrl: jest.fn((value: string) => {
        if (!value.trim()) throw new BadRequestException('invalid URL');
        return value;
      }),
    };
    const service = new RadioService(
      prisma as never,
      palazzo as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    return { service, upsert, palazzo };
  };
  const blank = {
    palazzoUrl: '',
    bumperEnabled: false,
    bumperInterval: null,
    bumperInstantIds: [],
    bumperMode: null,
    enabled: false,
  };

  it('saves the blank form, with the defaults for what it leaves empty', async () => {
    const { service, upsert, palazzo } = build();

    await expect(
      service.updateRadioSettings('new-show', blank as never),
    ).resolves.toMatchObject({
      palazzoUrl: 'http://palazzo:3100',
      bumperMode: 'sequential',
      bumperInterval: null,
      enabled: false,
    });
    expect(palazzo.validateBaseUrl).not.toHaveBeenCalled();
    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('bumperMode');
    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('palazzoUrl');
  });

  it('reads a null in any optional field as not set', async () => {
    const { service, upsert } = build();

    await service.updateRadioSettings('new-show', {
      palazzoUrl: null,
      bumperEnabled: null,
      bumperInstantIds: null,
      bumperMode: null,
      enabled: null,
      segueMode: null,
      similarityMode: null,
      similarityPool: null,
      similarityThreshold: null,
      similarityWindowSeconds: null,
    } as never);

    expect(upsert.mock.calls[0][0].update).toEqual({});
  });

  it('still refuses a blank engine URL when the save turns radio on, and a wrong value anywhere', async () => {
    const { service, upsert } = build();

    await expect(
      service.updateRadioSettings('new-show', {
        ...blank,
        enabled: true,
      } as never),
    ).rejects.toThrow('invalid URL');
    await expect(
      service.updateRadioSettings('new-show', {
        ...blank,
        bumperMode: 'shuffled',
      } as never),
    ).rejects.toThrow('bumperMode must be sequential or random');
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('RadioService recovery playlist', () => {
  it('verifies managed audio, prepares Palazzo, then persists the ready version', async () => {
    const settings = {
      id: 9,
      palazzoUrl: 'http://palazzo:3100',
      fillerSongIds: [] as number[],
      fillerVersion: null as string | null,
    };
    const prisma = {
      programState: {
        findUnique: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve({ radioSettings: settings }),
          ),
      },
      // No program radio filler configured (gaulatti/alcantara#126).
      fillerLeg: { findUnique: jest.fn().mockResolvedValue(null) },
      song: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 5,
            enabled: true,
            audioUrl: 'https://media-test.s3.amazonaws.com/song.mp3',
          },
        ]),
      },
      radioSettings: {
        update: jest
          .fn()
          .mockImplementation(({ data }: Data) =>
            Promise.resolve(Object.assign(settings, data)),
          ),
      },
    };
    const palazzo = {
      prepareFiller: jest.fn().mockResolvedValue(undefined),
      getAutomation: jest.fn().mockResolvedValue({
        lastSequence: 1,
        requestedState: 'stopped',
        actualState: 'stopped',
        filler: { activeVersion: null, ready: false },
      }),
    };
    const config = {
      get: (key: string) =>
        key === 'MEDIA_S3_BUCKET' ? 'media-test' : 'us-east-1',
    } as never;
    const request = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('fixture audio'));
    try {
      const metrics = new RadioMetricsService();
      const result = await new RadioService(
        prisma as never,
        palazzo as never,
        config,
        metrics,
        {
          teamId: 0,
        } as never,
      ).prepareRecoveryPlaylist('radio-1', [5]);
      expect(result.selectedSongIds).toEqual([5]);
      expect(palazzo.prepareFiller).toHaveBeenCalledWith(
        'http://palazzo:3100',
        'radio-1',
        expect.stringMatching(/^filler-/),
        [
          {
            id: 'song-5',
            sha256: createHash('sha256').update('fixture audio').digest('hex'),
            downloadUrl: 'https://media-test.s3.amazonaws.com/song.mp3',
          },
        ],
      );
      expect(
        prisma.radioSettings.update.mock.invocationCallOrder[0],
      ).toBeGreaterThan(palazzo.prepareFiller.mock.invocationCallOrder[0]);
      expect(metrics.render()).toContain(
        'alcantara_radio_recovery_preparations_total{result="ready"} 1',
      );
    } finally {
      request.mockRestore();
    }
  });

  it('rejects off-bucket URLs before downloading or preparing', async () => {
    const prisma = {
      programState: {
        findUnique: jest.fn().mockResolvedValue({
          radioSettings: { id: 9, palazzoUrl: 'http://palazzo:3100' },
        }),
      },
      fillerLeg: { findUnique: jest.fn().mockResolvedValue(null) },
      song: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 5, enabled: true, audioUrl: 'http://internal.test/audio' },
          ]),
      },
    };
    const palazzo = { prepareFiller: jest.fn() };
    const request = jest.spyOn(globalThis, 'fetch');
    try {
      const metrics = new RadioMetricsService();
      await expect(
        new RadioService(
          prisma as never,
          palazzo as never,
          { get: () => 'media-test' } as never,
          metrics,
          { teamId: 0 } as never,
        ).prepareRecoveryPlaylist('radio-1', [5]),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(request).not.toHaveBeenCalled();
      expect(palazzo.prepareFiller).not.toHaveBeenCalled();
      expect(metrics.render()).toContain(
        'alcantara_radio_recovery_preparations_total{result="failed"} 1',
      );
    } finally {
      request.mockRestore();
    }
  });

  it('rejects reads and updates for a program that does not exist', async () => {
    const prisma = {
      programState: { findUnique: jest.fn().mockResolvedValue(null) },
      radioSettings: { upsert: jest.fn() },
    };
    const service = new RadioService(
      prisma as never,
      {} as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    await expect(service.getRadioSettings('missing')).rejects.toThrow(
      'Program not found',
    );
    await expect(
      service.updateRadioSettings('missing', { enabled: true }),
    ).rejects.toThrow('Program not found');
    expect(prisma.radioSettings.upsert).not.toHaveBeenCalled();
  });

  it('refuses Palazzo commands when stored settings carry no Palazzo URL', async () => {
    const prisma = {
      programState: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 10, radioSettings: { id: 9 } }),
      },
    };
    const palazzo = { getPlaybackState: jest.fn() };
    const service = new RadioService(
      prisma as never,
      palazzo as never,
      {} as never,
      new RadioMetricsService(),
      { teamId: 0 } as never,
    );
    await expect(service.getPlaybackState('radio')).rejects.toThrow(
      'playback state is unavailable',
    );
    expect(palazzo.getPlaybackState).not.toHaveBeenCalled();
  });
});
