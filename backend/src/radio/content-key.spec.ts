import { ConfigService } from '@nestjs/config';
import { PalazzoMachineClient } from './palazzo-machine.client';
import { RadioMetricsService } from './radio-metrics.service';
import { instantContentKey } from './content-key';
import { RadioController } from './radio.controller';

// gaulatti/palazzo#64, the sender side of the contract pinned on that issue: an instant payload and a spot payload carry
// `contentKey` when it is known, and carry nothing otherwise.

const PROGRAM_ID = 'radio-1';
const BASE_URL = 'http://palazzo:3100';
const UPDATED = new Date('2026-11-29T10:00:00.000Z');

const config = {
  get: (key: string) =>
    ({ NODE_ENV: 'test', PALAZZO_ALLOWED_URLS: BASE_URL })[key],
} as unknown as ConfigService;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type SentFetch = jest.Mock<Promise<Response>, [string, RequestInit?]>;

function setup(response: Response) {
  const fetchImpl: SentFetch = jest
    .fn<Promise<Response>, [string, RequestInit?]>()
    .mockResolvedValueOnce(response);
  const client = new PalazzoMachineClient(
    config as never,
    new RadioMetricsService(),
    fetchImpl as unknown as typeof fetch,
  );
  return { client, fetchImpl };
}

// The wire contract for the content key: an instant carries it at the top level, and an announced spot inside its bumper.
type WireBody = {
  contentKey?: string;
  bumper?: { playbackId: string; url: string; contentKey?: string };
};

/** The JSON body the client sent in its one request, read as the wire contract. */
function sentBody(fetchImpl: SentFetch): WireBody {
  const body = fetchImpl.mock.calls[0][1]?.body;
  if (typeof body !== 'string') throw new Error('the request body is not text');
  const parsed: unknown = JSON.parse(body);
  return parsed as WireBody;
}

describe('instantContentKey', () => {
  it('names the asset and the time its audio last changed', () => {
    expect(instantContentKey({ assetId: 'asset-9', updatedAt: UPDATED })).toBe(
      'asset:asset-9:2026-11-29T10:00:00.000Z',
    );
  });

  it('is absent for an instant with no asset, so Palazzo keys it by address as before', () => {
    expect(
      instantContentKey({ assetId: null, updatedAt: UPDATED }),
    ).toBeUndefined();
  });

  it('changes when the audio is replaced, and not otherwise', () => {
    const before = instantContentKey({
      assetId: 'asset-9',
      updatedAt: UPDATED,
    });
    const later = instantContentKey({
      assetId: 'asset-9',
      updatedAt: new Date('2026-11-30T00:00:00.000Z'),
    });
    expect(later).not.toBe(before);
    expect(instantContentKey({ assetId: 'asset-9', updatedAt: UPDATED })).toBe(
      before,
    );
  });
});

describe('PalazzoMachineClient content key on the wire', () => {
  it('sends contentKey on an instant payload when it is known', async () => {
    const { client, fetchImpl } = setup(
      json(200, { ok: true, playbackRequestId: 'i-1' }),
    );
    await client.playInstant(BASE_URL, PROGRAM_ID, {
      playbackId: 'i-1',
      url: 'https://media.example/i.mp3',
      contentKey: 'asset:asset-9:2026-11-29T10:00:00.000Z',
    });
    const body = sentBody(fetchImpl);
    expect(body.contentKey).toBe('asset:asset-9:2026-11-29T10:00:00.000Z');
  });

  it('sends no contentKey on an instant payload when it is not known', async () => {
    const { client, fetchImpl } = setup(
      json(200, { ok: true, playbackRequestId: 'i-1' }),
    );
    await client.playInstant(BASE_URL, PROGRAM_ID, {
      playbackId: 'i-1',
      url: 'https://media.example/i.mp3',
    });
    const body = sentBody(fetchImpl);
    expect(body).not.toHaveProperty('contentKey');
  });

  it('sends the bumper contentKey with an announced spot when it is known', async () => {
    const { client, fetchImpl } = setup(
      json(200, { ok: true, playbackRequestId: 'n-1', state: 'queued' }),
    );
    await client.announceNext(BASE_URL, PROGRAM_ID, {
      playbackId: 'n-1',
      url: 'https://media.example/next.mp3',
      title: 'Harbor Light',
      artist: 'The Lighthouse Keepers',
      coverUrl: 'https://media.example/next.jpg',
      bumper: {
        playbackId: 'spot-1',
        url: 'https://media.example/spot.mp3',
        contentKey: 'asset:asset-9:2026-11-29T10:00:00.000Z',
      },
    } as never);
    const body = sentBody(fetchImpl);
    expect(body.bumper).toEqual({
      playbackId: 'spot-1',
      url: 'https://media.example/spot.mp3',
      contentKey: 'asset:asset-9:2026-11-29T10:00:00.000Z',
    });
  });

  it('sends a bumper with no contentKey when it is not known', async () => {
    const { client, fetchImpl } = setup(
      json(200, { ok: true, playbackRequestId: 'n-1', state: 'queued' }),
    );
    await client.announceNext(BASE_URL, PROGRAM_ID, {
      playbackId: 'n-1',
      url: 'https://media.example/next.mp3',
      title: 'Harbor Light',
      artist: 'The Lighthouse Keepers',
      coverUrl: 'https://media.example/next.jpg',
      bumper: { playbackId: 'spot-1', url: 'https://media.example/spot.mp3' },
    } as never);
    const body = sentBody(fetchImpl);
    expect(body.bumper).toEqual({
      playbackId: 'spot-1',
      url: 'https://media.example/spot.mp3',
    });
  });
});

describe('RadioController instant route (gaulatti/palazzo#64)', () => {
  it('hands the validated instant row on, so the service names its content key', async () => {
    const row = {
      assetId: 'asset-9',
      updatedAt: UPDATED,
      audioUrl: 'https://media.example/i.mp3',
    };
    const radioService = {
      instantForRoutePlay: jest.fn().mockResolvedValue(row),
      playInstant: jest.fn().mockResolvedValue(undefined),
    };
    const controller = new RadioController(
      radioService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      controller.playInstant('radio-1', {
        audioUrl: 'https://media.example/i.mp3',
        instantId: 7,
        volume: 0.5,
      }),
    ).resolves.toEqual({ ok: true });
    expect(radioService.instantForRoutePlay).toHaveBeenCalledWith(
      'radio-1',
      7,
      'https://media.example/i.mp3',
    );
    expect(radioService.playInstant).toHaveBeenCalledWith(
      'radio-1',
      'https://media.example/i.mp3',
      0.5,
      undefined,
      row,
    );
  });
});
