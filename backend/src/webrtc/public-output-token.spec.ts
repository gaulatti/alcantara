import { isolateEnv } from '../../test/env-isolation';
const restoreEnv = isolateEnv();
afterAll(restoreEnv);
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  PUBLIC_OUTPUT_TOKEN_LIMIT,
  publicOutputRoomName,
} from './public-output';
import { WebrtcController } from './webrtc.controller';
import { WebrtcService } from './webrtc.service';

// The public on-air page draws guests with no credential (gaulatti/alcantara#905): its token may only watch the
// program's public output room, never the program room.

const config = {
  LIVEKIT_WS_URL: 'wss://livekit.example.test',
  LIVEKIT_API_URL: 'http://api.example.test:7880',
  LIVEKIT_API_KEY: 'fictional-key',
  LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
  WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
};

function build(templateUrl: string | null = 'https://cdn.example/m.json') {
  const findUnique = jest.fn(() =>
    Promise.resolve(templateUrl === null ? null : { templateUrl }),
  );
  const metrics = new ManagedMetricsService();
  const record = jest.spyOn(metrics, 'recordPublicOutputToken');
  const service = new WebrtcService(
    new ConfigService(config),
    { programState: { findUnique } } as never,
    metrics,
  );
  return { service, record, findUnique, metrics };
}

const claims = (token: string) =>
  JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  ) as {
    sub: string;
    exp: number;
    nbf: number;
    video: Record<string, unknown>;
  };

describe('the public output token', () => {
  let list: jest.SpyInstance;
  let create: jest.SpyInstance;

  beforeEach(() => {
    list = jest
      .spyOn(RoomServiceClient.prototype, 'listRooms')
      .mockResolvedValue([]);
    create = jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('watches the public room only: no publishing, no data, hidden, five minutes', async () => {
    const { service, record, findUnique } = build();
    const answer = await service.createPublicOutputToken(' fifthbell ');
    expect(answer).toMatchObject({
      serverUrl: 'wss://livekit.example.test',
      roomName: 'public-output-fifthbell',
      expiresInSeconds: 300,
    });
    const { sub, video, exp, nbf } = claims(answer.token);
    expect(sub).toMatch(/^public-viewer-[0-9a-f-]{36}$/);
    expect(video).toEqual({
      room: 'public-output-fifthbell',
      roomJoin: true,
      canPublish: false,
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      hidden: true,
    });
    // The two claims are stamped separately, so a second boundary can fall between them.
    expect(exp - nbf).toBeGreaterThanOrEqual(299);
    expect(exp - nbf).toBeLessThanOrEqual(300);
    expect(findUnique).toHaveBeenCalledWith({
      where: { programId: 'fifthbell' },
      select: { templateUrl: true },
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'public-output-fifthbell',
        maxParticipants: 24,
      }),
    );
    expect(record).toHaveBeenCalledWith('issued');
  });

  it('never names a program room, whatever the program is called', () => {
    for (const programId of ['fifthbell', 'public-fifthbell', 'output-x'])
      expect(publicOutputRoomName(programId)).not.toMatch(/^alcantara-/);
  });

  it('keeps an existing room', async () => {
    list.mockResolvedValue([{ name: 'public-output-main' }]);
    await build().service.createPublicOutputToken('main');
    expect(create).not.toHaveBeenCalled();
  });

  it.each([null, ''])(
    'answers 404 for a program with no public output (%p)',
    async (templateUrl) => {
      const { service, record } = build(templateUrl);
      await expect(service.createPublicOutputToken('main')).rejects.toThrow(
        NotFoundException,
      );
      expect(record).toHaveBeenCalledWith('not_found');
      expect(list).not.toHaveBeenCalled();
    },
  );

  it('limits the tokens of one program per minute, and not of another', async () => {
    const { service, record } = build();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    for (let i = 0; i < PUBLIC_OUTPUT_TOKEN_LIMIT; i += 1)
      await service.createPublicOutputToken('main');
    await expect(service.createPublicOutputToken('main')).rejects.toMatchObject(
      { status: 429 },
    );
    expect(record).toHaveBeenCalledWith('rate_limited');
    await expect(
      service.createPublicOutputToken('other'),
    ).resolves.toBeDefined();
    now.mockReturnValue(1_000_000 + 60_000);
    await expect(
      service.createPublicOutputToken('main'),
    ).resolves.toBeDefined();
  });

  it('answers 503 when LiveKit cannot be reached, and 400 for a bad id', async () => {
    list.mockRejectedValue(new Error('down'));
    const { service, record, metrics } = build();
    await expect(service.createPublicOutputToken('main')).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(record).toHaveBeenCalledWith('failure');
    await expect(service.createPublicOutputToken('a/b')).rejects.toThrow(
      BadRequestException,
    );
    expect(await metrics.registry.metrics()).toContain(
      'alcantara_webrtc_public_token_total{result="failure"} 1',
    );
  });

  it('is served on POST /webrtc/public-output-token with the program from the body', async () => {
    const createPublicOutputToken = jest.fn().mockResolvedValue({ token: 't' });
    const controller = new WebrtcController({
      createPublicOutputToken,
    } as never);
    await expect(
      controller.publicOutputToken({ programId: 'main' }),
    ).resolves.toEqual({ token: 't' });
    expect(createPublicOutputToken).toHaveBeenCalledWith('main');
  });
});
