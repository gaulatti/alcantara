/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EMPTY } from 'rxjs';
import { noRecorder } from '../operator-change/operator-change-recorder.testing';
import { parseProgramLook, readProgramLook } from './program-look';
import { ProgramController } from './program.controller';
import { ProgramService } from './program.service';

jest.mock('../media-assets/media-asset-sync', () => ({
  deleteMediaAsset: jest.fn().mockResolvedValue(undefined),
  syncAudioClipAsset: jest.fn().mockResolvedValue(undefined),
}));

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    programId: 'main',
    type: 'tv',
    activeSceneId: null,
    stagedSceneId: null,
    fadeToBlack: false,
    look: null,
    activeScene: null,
    scenes: [],
    mediaGroups: [],
    stingers: [],
    flightSequences: [],
    songSequence: null,
    audioMixer: null,
    ...overrides,
  } as any;
}

function build(state: any = makeState()) {
  const stored = { ...state };
  const prisma = {
    program: { findUnique: jest.fn().mockResolvedValue(null) },
    $extends: jest.fn(function (this: unknown) {
      return this;
    }),
    programState: {
      findUnique: jest.fn(() => Promise.resolve({ ...stored })),
      upsert: jest.fn().mockResolvedValue({}),
      // What the database does with the column: DbNull stores SQL NULL.
      update: jest.fn(({ data }: { data: { look: unknown } }) => {
        stored.look = data.look === Prisma.DbNull ? null : data.look;
        return Promise.resolve({});
      }),
    },
  };
  const engine = {
    handleSequenceUpdated: jest.fn(),
    handleStopSong: jest.fn(),
    activeSongPlaybackId: jest.fn().mockReturnValue(null),
    setBroadcastHandler: jest.fn(),
    trackEvents$: EMPTY,
  };
  const service = new ProgramService(
    prisma as never,
    {} as never,
    engine as never,
    undefined as never,
    { observe: jest.fn() } as never,
    noRecorder(),
  );
  return { service, prisma };
}

describe('show-wide look', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('parseProgramLook', () => {
    it('keeps the keys that are true or false, and reads null or absent as per scene', () => {
      expect(
        parseProgramLook({
          showWorldClocks: false,
          showLogo: true,
          showPlaybackProgress: null,
        }),
      ).toEqual({ showWorldClocks: false, showLogo: true });
      expect(parseProgramLook({ showLogo: undefined })).toBeNull();
      expect(parseProgramLook({})).toBeNull();
    });

    it.each([
      ['an unknown key', { showTicker: true }],
      ['a string value', { showLogo: 'true' }],
      ['a number value', { showWorldClocks: 1 }],
      ['an object value', { showPlaybackProgress: {} }],
      ['an array body', [true]],
      ['a null body', null],
      ['a string body', 'showLogo'],
    ])('refuses %s', (_label, body) => {
      expect(() => parseProgramLook(body)).toThrow(BadRequestException);
    });
  });

  describe('readProgramLook', () => {
    it('cuts what is stored to its boolean keys, and is null when none is set', () => {
      expect(
        readProgramLook({ showLogo: false, showWorldClocks: 'x', other: 1 }),
      ).toEqual({ showLogo: false });
      for (const value of [null, undefined, 'x', [], {}, { showLogo: null }])
        expect(readProgramLook(value)).toBeNull();
    });
  });

  describe('setProgramLook', () => {
    it('stores the look, answers the state with it and sends it to the pages', async () => {
      const { service, prisma } = build();
      const broadcast = jest.spyOn(service, 'broadcastUpdate');
      const result = await service.setProgramLook(
        { showWorldClocks: false, showLogo: null },
        'main',
      );
      expect(prisma.programState.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { look: { showWorldClocks: false } },
      });
      expect(result.look).toEqual({ showWorldClocks: false });
      expect(typeof result.version).toBe('number');
      expect(broadcast).toHaveBeenCalledWith(
        'main',
        expect.objectContaining({
          type: 'program_look',
          programId: 'main',
          look: { showWorldClocks: false },
          state: expect.objectContaining({ look: { showWorldClocks: false } }),
        }),
      );
    });

    it('replaces the whole look: a key left out goes back to each scene', async () => {
      const { service, prisma } = build(
        makeState({ look: { showLogo: false, showWorldClocks: false } }),
      );
      const result = await service.setProgramLook({ showLogo: true }, 'main');
      expect(prisma.programState.update.mock.calls[0][0].data).toEqual({
        look: { showLogo: true },
      });
      expect(result.look).toEqual({ showLogo: true });
    });

    it('stores null in the column when no key is set', async () => {
      const { service, prisma } = build(
        makeState({ look: { showLogo: false } }),
      );
      const broadcast = jest.spyOn(service, 'broadcastUpdate');
      const result = await service.setProgramLook(
        { showLogo: null, showWorldClocks: null, showPlaybackProgress: null },
        'main',
      );
      expect(prisma.programState.update.mock.calls[0][0].data.look).toBe(
        Prisma.DbNull,
      );
      expect(result.look).toBeNull();
      expect(broadcast.mock.calls[0][1]).toMatchObject({
        type: 'program_look',
        look: null,
      });
    });

    it('is a change to the state, so a take prepared before it is stale', async () => {
      const { service } = build();
      const versions = service as unknown as {
        getProgramTopicVersion(programId: string, topic: string): number;
      };
      const before = versions.getProgramTopicVersion('main', 'state');
      const result = await service.setProgramLook({ showLogo: false }, 'main');
      expect(result.version).toBe(before + 1);
      expect(versions.getProgramTopicVersion('main', 'state')).toBe(before + 1);
    });

    it('refuses a bad body before reading or writing anything', async () => {
      const { service, prisma } = build();
      const broadcast = jest.spyOn(service, 'broadcastUpdate');
      await expect(
        service.setProgramLook({ showLogo: 'yes' }, 'main'),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.setProgramLook({ showTicker: true }, 'main'),
      ).rejects.toThrow('Unknown show look option: showTicker');
      expect(prisma.programState.findUnique).not.toHaveBeenCalled();
      expect(prisma.programState.update).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('throws for a missing program and refuses a radio program', async () => {
      const missing = build();
      missing.prisma.programState.findUnique.mockResolvedValue(null as never);
      await expect(missing.service.setProgramLook({}, 'main')).rejects.toThrow(
        'Program not found',
      );
      const radio = build(makeState({ type: 'radio' }));
      await expect(
        radio.service.setProgramLook({ showLogo: true }, 'main'),
      ).rejects.toThrow('Radio programs do not support a show look');
      expect(radio.prisma.programState.update).not.toHaveBeenCalled();
    });
  });

  it('the route hands the body and the program to the service', async () => {
    const setProgramLook = jest.fn().mockResolvedValue({ look: null });
    const controller = new ProgramController(
      { setProgramLook } as never,
      {} as never,
      {} as never,
    );
    await controller.setProgramLookById('station', { showLogo: false });
    expect(setProgramLook).toHaveBeenCalledWith({ showLogo: false }, 'station');
  });
});
