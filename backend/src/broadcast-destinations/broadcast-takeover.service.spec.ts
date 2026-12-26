import { NotFoundException } from '@nestjs/common';
import {
  BroadcastTakeoverService,
  TAKEOVER_PREFIX,
  isTakeoverId,
  takeoverIngestUrl,
} from './broadcast-takeover.service';

function service(chains: string[], tv: string[] = chains) {
  const audits: Array<{ destinationId: string; outcome: string }> = [];
  const prisma = {
    mediaChain: {
      findMany: jest.fn(() => chains.map((programId) => ({ programId }))),
    },
    programState: {
      findMany: jest.fn(() => tv.map((programId) => ({ programId }))),
    },
    broadcastIngestAccess: {
      create: jest.fn(({ data }) => {
        audits.push(data);
        return data;
      }),
    },
  };
  const instance = new BroadcastTakeoverService(prisma as never);
  instance.secretClient = {
    send: () => Promise.resolve({ SecretString: '{"token":"pat value/1"}' }),
  };
  return { instance, audits, prisma };
}

describe('takeover destinations', () => {
  const before = process.env.CONDELL_TAKEOVER_INGEST_URL;
  afterEach(() => {
    if (before === undefined) delete process.env.CONDELL_TAKEOVER_INGEST_URL;
    else process.env.CONDELL_TAKEOVER_INGEST_URL = before;
  });

  it('accepts only a plain rtmp application address', () => {
    expect(takeoverIngestUrl('rtmp://croccante.example:1935/ingest/')).toBe(
      'rtmp://croccante.example:1935/ingest',
    );
    for (const bad of [
      undefined,
      '',
      'https://x/ingest',
      'rtmp://user:pw@x/ingest',
      'rtmp://x/ingest?key=1',
      'rtmp://x/a/b',
    ])
      expect(takeoverIngestUrl(bad)).toBe('');
  });

  it('lists nothing until an ingest address a studio can reach is configured', async () => {
    delete process.env.CONDELL_TAKEOVER_INGEST_URL;
    expect(await service(['modoitaliano.tv']).instance.list()).toEqual([]);
  });

  it('lists one destination per TV program switched to Broadcast', async () => {
    process.env.CONDELL_TAKEOVER_INGEST_URL = 'rtmp://croccante.example/ingest';
    const { instance } = service(
      ['main', 'modoitaliano.fm', 'modoitaliano.tv'],
      ['main', 'modoitaliano.tv'],
    );
    expect(await instance.list()).toEqual([
      expect.objectContaining({
        id: `${TAKEOVER_PREFIX}main`,
        displayName: 'Take over main',
        takeover: true,
      }),
      expect.objectContaining({
        id: `${TAKEOVER_PREFIX}modoitaliano.tv`,
        displayName: 'Take over modoitaliano.tv',
      }),
    ]);
    expect(isTakeoverId(`${TAKEOVER_PREFIX}main`)).toBe(true);
    expect(isTakeoverId('youtube-main')).toBe(false);
  });

  it("issues Croccante's ingest and the publish credential in the publish name, and records it", async () => {
    process.env.CONDELL_TAKEOVER_INGEST_URL = 'rtmp://croccante.example/ingest';
    const { instance, audits } = service(['modoitaliano.tv']);
    const credential = await instance.issue(
      `${TAKEOVER_PREFIX}modoitaliano.tv`,
      'user-1',
      0,
    );
    expect(credential.ingestUrl).toBe('rtmp://croccante.example/ingest');
    expect(credential.streamKey).toBe('modoitaliano.tv?key=pat%20value%2F1');
    expect(audits).toEqual([
      expect.objectContaining({ subject: 'user-1', outcome: 'issued' }),
    ]);
  });

  it('refuses a program that is not broadcasting, and records the attempt', async () => {
    process.env.CONDELL_TAKEOVER_INGEST_URL = 'rtmp://croccante.example/ingest';
    const { instance, audits } = service(['main']);
    await expect(
      instance.issue(`${TAKEOVER_PREFIX}other`, 'user-1', 0),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(audits[0].outcome).toBe('not_found');
  });
});
