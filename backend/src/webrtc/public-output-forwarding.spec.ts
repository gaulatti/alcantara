import { isolateEnv } from '../../test/env-isolation';
const restoreEnv = isolateEnv();
afterAll(restoreEnv);
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  publicOutputSlots,
  sceneGuestSlots,
  type PublicOutputGuest,
  type PublicOutputProgram,
} from './public-output';
import { WebrtcController } from './webrtc.controller';
import { WebrtcService } from './webrtc.service';

// Only what is on Program may reach the public output (gaulatti/alcantara#905): never Preview, never an off-air
// guest.

const scene = (slotNumber?: unknown, componentType = 'webrtc-guest') => ({
  metadata: JSON.stringify({ 'webrtc-guest': { slotNumber } }),
  layout: { componentType },
});
const program = (
  over: Partial<PublicOutputProgram> = {},
): PublicOutputProgram => ({
  fadeToBlack: false,
  activeScene: scene(2),
  ...over,
});
const guest = (
  slotNumber: number,
  over: Partial<PublicOutputGuest> = {},
): PublicOutputGuest => ({
  participantIdentity: `guest-${slotNumber}`,
  slotNumber,
  onAir: true,
  sourceMuted: false,
  ...over,
});
const route = (programVideo: boolean, programAudio: boolean) => [
  { sourceKey: 'guest:2', programVideo, programAudio },
];
const onProgram = [
  {
    participantIdentity: 'guest-2',
    trackName: 'guest-slot-2',
    slotNumber: 2,
    video: true,
    audio: true,
  },
];

describe('what the public output may carry', () => {
  it('carries the guest the scene on air draws, and only that one', () => {
    expect(publicOutputSlots(program(), [guest(1), guest(2)], [])).toEqual(
      onProgram,
    );
  });

  it('carries every guest a scene shows together, each by its own cue and route', () => {
    const together = {
      metadata: JSON.stringify({
        'webrtc-guest': { slotNumber: 3, slotNumbers: [3, 1, 4, 4, 9, 'x'] },
      }),
      layout: { componentType: 'webrtc-guest' },
    };
    expect(sceneGuestSlots(together)).toEqual([3, 1, 4]);
    const slots = publicOutputSlots(
      program({ activeScene: together }),
      [guest(1), guest(2), guest(3), guest(4, { onAir: false })],
      [{ sourceKey: 'guest:1', programVideo: true, programAudio: false }],
    );
    expect(
      slots.map((slot) => [slot.slotNumber, slot.video, slot.audio]),
    ).toEqual([
      [3, true, true],
      [1, true, false],
    ]);
    // A scene without a list shows the one slot, as before.
    expect(sceneGuestSlots(scene(2))).toEqual([2]);
    expect(sceneGuestSlots(scene(2, 'chyron'))).toEqual([]);
  });

  it('never carries a guest who is only in Preview', () => {
    // The staged scene is not even read: the program on air shows headlines while slot 2 is staged.
    const withPreview = {
      ...program({ activeScene: scene(2, 'fifthbell-content') }),
      stagedScene: scene(2),
    };
    expect(publicOutputSlots(withPreview, [guest(2)], [])).toEqual([]);
    // A Preview route changes nothing either: only the Program route counts.
    expect(
      publicOutputSlots(program(), [guest(2)], [
        { ...route(false, false)[0], previewVideo: true, previewAudio: true },
      ] as never),
    ).toEqual([]);
  });

  it('never carries an off-air guest, whatever the scene and route say', () => {
    expect(
      publicOutputSlots(
        program(),
        [guest(2, { onAir: false }), guest(1)],
        route(true, true),
      ),
    ).toEqual([]);
  });

  it.each([
    ['faded to black', program({ fadeToBlack: true })],
    ['off air', program({ activeScene: null })],
  ])('carries nothing while the program is %s', (_name, state) => {
    expect(publicOutputSlots(state, [guest(2)], [])).toEqual([]);
  });

  it('follows the Program route and the studio mute, track by track', () => {
    expect(
      publicOutputSlots(program(), [guest(2)], route(false, true)),
    ).toEqual([{ ...onProgram[0], video: false }]);
    expect(
      publicOutputSlots(program(), [guest(2)], route(true, false)),
    ).toEqual([{ ...onProgram[0], audio: false }]);
    expect(
      publicOutputSlots(program(), [guest(2, { sourceMuted: true })], []),
    ).toEqual([{ ...onProgram[0], audio: false }]);
    expect(
      publicOutputSlots(
        program(),
        [guest(2, { sourceMuted: true })],
        route(false, true),
      ),
    ).toEqual([]);
  });

  it.each([undefined, 0, 7, '2'])(
    'reads slot %p as slot 1, as the pages do',
    (slot) => {
      expect(
        publicOutputSlots(
          program({ activeScene: scene(slot) }),
          [guest(1)],
          [],
        ),
      ).toHaveLength(1);
    },
  );

  it.each([null, 'not json', 'null'])(
    'reads scene metadata %p as slot 1',
    (metadata) => {
      const activeScene = {
        metadata,
        layout: { componentType: 'toni-logo, webrtc-guest' },
      };
      expect(
        publicOutputSlots(program({ activeScene }), [guest(1)], []),
      ).toHaveLength(1);
    },
  );
});

describe('external sources in the public output', () => {
  const id = 'aded9da7-1a65-42ce-950b-6e010a70586b';
  const external = (programVideo: boolean, programAudio: boolean) => ({
    sourceKey: `external:${id}`,
    programVideo,
    programAudio,
    previewVideo: true,
    previewAudio: true,
  });
  const noGuestScene = program({ activeScene: null });

  it('carries a source on Program, with no guest and no scene needed', () => {
    expect(
      publicOutputSlots(noGuestScene, [], [external(true, false)]),
    ).toEqual([
      {
        participantIdentity: `source-${id}`,
        trackName: `source-${id}`,
        slotNumber: null,
        video: true,
        audio: false,
      },
    ]);
  });

  it('never carries a source that is only in Preview, or while faded', () => {
    expect(
      publicOutputSlots(noGuestScene, [], [external(false, false)]),
    ).toEqual([]);
    expect(
      publicOutputSlots(
        program({ fadeToBlack: true }),
        [],
        [external(true, true)],
      ),
    ).toEqual([]);
  });

  it('opens a router for a public output with a source on Program', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ programId: 'main' }, { programId: 'main' }]);
    const service = new WebrtcService(
      new ConfigService({}),
      { sourceRoute: { findMany } } as never,
      new ManagedMetricsService(),
    );
    await expect(service.programsWithPublicSources()).resolves.toEqual([
      'main',
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        sourceKey: { startsWith: 'external:' },
        OR: [{ programVideo: true }, { programAudio: true }],
        program: { templateUrl: { not: null } },
      },
      select: { programId: true },
    });
  });
});

const config = {
  LIVEKIT_WS_URL: 'wss://livekit.example.test',
  LIVEKIT_API_URL: 'http://api.example.test:7880',
  LIVEKIT_API_KEY: 'fictional-key',
  LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
  WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
};

function build(row: object | null) {
  const prisma = {
    programState: { findUnique: jest.fn().mockResolvedValue(row) },
    guestInvitation: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'a',
          slotNumber: 2,
          cue: 'live',
          cueSessionId: 's',
          admittedAt: new Date(),
          activeSessionId: 's',
          sourceMuted: false,
        },
        { id: 'unslotted', slotNumber: null },
        {
          id: 'b',
          slotNumber: 3,
          cue: 'standby',
          cueSessionId: 's',
          admittedAt: new Date(),
          activeSessionId: 's',
          sourceMuted: false,
        },
      ]),
    },
    sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
    sourcePan: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new WebrtcService(
    new ConfigService(config),
    prisma as never,
    new ManagedMetricsService(),
  );
  jest
    .spyOn(service, 'authorizeFor')
    .mockImplementation((_endpoint, _key, id) => Promise.resolve(String(id)));
  return { service, prisma };
}

describe('the forwarder endpoints', () => {
  beforeEach(() => {
    jest.spyOn(RoomServiceClient.prototype, 'listRooms').mockResolvedValue([]);
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
  });
  afterEach(() => jest.restoreAllMocks());

  const row = {
    templateUrl: 'https://cdn.example/m.json',
    fadeToBlack: false,
    activeScene: scene(2),
  };

  it('answers the slots on Program, never reading the staged scene', async () => {
    const { service, prisma } = build(row);
    const answer = await service.getPublicOutputState('key', 'main');
    expect(answer.programId).toBe('main');
    // Slot 2 is cued live and on the scene; slot 3 is only on standby.
    expect(answer.slots).toEqual([
      {
        participantIdentity: 'guest-a',
        trackName: 'guest-slot-2',
        slotNumber: 2,
        video: true,
        audio: true,
      },
    ]);
    expect(
      JSON.stringify(prisma.programState.findUnique.mock.calls),
    ).not.toContain('stagedScene');
  });

  it('gives the forwarder a publish-only token for the public room', async () => {
    const { service } = build(row);
    const answer = await service.createRendererToken(
      'key',
      'main',
      'public-output',
    );
    const claims = JSON.parse(
      Buffer.from(answer.token.split('.')[1], 'base64url').toString('utf8'),
    ) as { sub: string; video: Record<string, unknown> };
    expect(answer.roomName).toBe('public-output-main');
    expect(claims.sub).toBe('public-forwarder-main');
    expect(claims.video).toEqual({
      room: 'public-output-main',
      roomJoin: true,
      canPublish: true,
      canPublishSources: ['camera', 'microphone'],
      canSubscribe: false,
      canPublishData: false,
    });
  });

  it('answers 404 without a public output and 503 without LiveKit', async () => {
    for (const missing of [null, { templateUrl: null }]) {
      const { service } = build(missing);
      await expect(service.getPublicOutputState('key', 'main')).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        service.createRendererToken('key', 'main', 'public-output'),
      ).rejects.toThrow(NotFoundException);
    }
    jest
      .spyOn(RoomServiceClient.prototype, 'listRooms')
      .mockRejectedValue(new Error('down'));
    await expect(
      build(row).service.createRendererToken('key', 'main', 'public-output'),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('is served on POST /webrtc/public-output-state with the renderer key', async () => {
    const getPublicOutputState = jest.fn().mockResolvedValue({ slots: [] });
    const controller = new WebrtcController({ getPublicOutputState } as never);
    await controller.publicOutputState('key', { programId: 'main' });
    expect(getPublicOutputState).toHaveBeenCalledWith('key', 'main');
  });
});
