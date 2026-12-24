import { isolateEnv } from '../../test/env-isolation';
const restoreEnv = isolateEnv();
afterAll(restoreEnv);
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { WebrtcController } from './webrtc.controller';
import { WebrtcService, programMonitorRoomName } from './webrtc.service';

// The on-air monitor (owner, 2026-12-24): Croccante feeds the program into room program-<condell stream id>; the
// panel subscribes with this token, which can neither publish nor be seen.

const config = {
  LIVEKIT_WS_URL: 'wss://livekit.example.test',
  LIVEKIT_API_URL: 'http://api.example.test:7880',
  LIVEKIT_API_KEY: 'fictional-key',
  LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
  WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
};
const service = (values: Record<string, string> = config) =>
  new WebrtcService(
    new ConfigService(values),
    {} as never,
    new ManagedMetricsService(),
  );
const claims = (token: string) =>
  JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  ) as {
    sub: string;
    metadata: string;
    video: Record<string, unknown>;
  };
const operator = { subject: 'user-1', principalId: 'prn_one' };

describe('the program monitor token', () => {
  it("joins Croccante's room for the program, by condell stream id", async () => {
    const result = await service().createProgramMonitorToken(
      operator,
      'modoitaliano.tv',
    );
    expect(result.roomName).toBe('program-modoitaliano.tv');
    expect(result.serverUrl).toBe('wss://livekit.example.test');
    // A program id that is not a stream id becomes its hashed stream id, as in the condell orders.
    expect(programMonitorRoomName('has space')).toMatch(
      /^program-p-[0-9a-f]{16}$/,
    );
  });

  it('subscribes only, hidden, and sends no data', async () => {
    const { token } = await service().createProgramMonitorToken(
      operator,
      'main',
    );
    const { video, metadata, sub } = claims(token);
    expect(video).toMatchObject({
      room: 'program-main',
      roomJoin: true,
      canPublish: false,
      canSubscribe: true,
      canPublishData: false,
      hidden: true,
    });
    expect(JSON.parse(metadata)).toEqual({ role: 'program-monitor' });
    expect(sub).toMatch(/^monitor-[0-9a-f]{20}-/);
    expect(sub).not.toContain('prn_one');
  });

  it('is refused without LiveKit', async () => {
    await expect(
      service({} as Record<string, string>).createProgramMonitorToken(
        operator,
        'main',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is served to the signed-in operator', async () => {
    const webrtc = {
      createProgramMonitorToken: jest.fn().mockResolvedValue('result'),
    };
    const controller = new WebrtcController(webrtc as never);
    await expect(
      controller.programMonitorToken(
        { user: { sub: 'user-1', principalId: 'prn_one' } },
        { programId: 'main' },
      ),
    ).resolves.toBe('result');
    expect(webrtc.createProgramMonitorToken).toHaveBeenCalledWith(operator, 'main');
  });
});
