/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-enum-comparison, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-return, @typescript-eslint/unbound-method, @typescript-eslint/no-unsafe-call -- LiveKit and Prisma are exercised through loosely typed fakes. */
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IngressClient, IngressInput } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { scriptedTransport } from '../outbound/safe-fetch.testing';
import { ExternalSourceIngress } from './external-source.ingress';
import {
  chooseHlsVariant,
  ExternalSourceSecurity,
} from './external-source.security';
import { ExternalSourcesService } from './external-sources.service';
import { externalReadiness } from '../routes/readiness-take-gate';

const keyring = '{"1":"YWxjYW50YXJhLWxvY2FsLXNvdXJjZS1rZXktMDAwMDA="}';
const auth = { teamId: 1, permissions: [] };
const PUBLIC = '93.184.216.34';

/** What LiveKit would hold, answered through the real adapter. */
function livekit() {
  const held = new Map<string, any>();
  let next = 0;
  const info = (id: string, input: number, opts: any, status = 0) => ({
    ingressId: id,
    roomName: opts.roomName,
    url: input === IngressInput.URL_INPUT ? '' : 'https://ingress.example/w',
    streamKey: input === IngressInput.URL_INPUT ? '' : `key-${id}`,
    state: { status },
  });
  const create = jest
    .spyOn(IngressClient.prototype, 'createIngress')
    .mockImplementation(async (input, opts) => {
      const id = `in-${++next}`;
      held.set(id, info(id, input, opts));
      return held.get(id);
    });
  const list = jest
    .spyOn(IngressClient.prototype, 'listIngress')
    .mockImplementation(async () => [...held.values()]);
  const remove = jest
    .spyOn(IngressClient.prototype, 'deleteIngress')
    .mockImplementation(async (id) => {
      if (!held.delete(id)) throw new Error('requested ingress not found');
      return {} as never;
    });
  return { held, create, list, remove };
}

function build(
  overrides: Record<string, unknown> = {},
  env: Record<string, string> = {},
) {
  const config = new ConfigService({
    EXTERNAL_SOURCE_CONFIG_CURRENT_VERSION: '1',
    EXTERNAL_SOURCE_CONFIG_KEYS: keyring,
    LIVEKIT_WS_URL: 'wss://livekit.example',
    LIVEKIT_API_KEY: 'key',
    LIVEKIT_API_SECRET: 'secret',
    ...env,
  });
  const security = new ExternalSourceSecurity(config);
  const transport = (overrides.transport as string) ?? 'whip';
  const pull = transport === 'hls' || transport === 'mp4';
  const encrypted = security.encrypt(
    1,
    'source-a',
    pull ? { url: `https://${PUBLIC}/live.m3u8` } : {},
  );
  let row: any = {
    id: 'source-a',
    teamId: 1,
    name: 'Camera',
    transport,
    lifecycle: 'waiting',
    health: 'unknown',
    normalizationProfile: '720p30',
    transportConfigCiphertext: encrypted.ciphertext,
    transportConfigNonce: encrypted.nonce,
    configKeyVersion: encrypted.keyVersion,
    credentialVersion: 1,
    ingressId: null,
    participantIdentity: null,
    revokedAt: null,
    programs: [{ programId: 'main' }, { programId: 'second' }],
    ...overrides,
  };
  const write = (data: any) => {
    const { programs, ...rest } = data;
    row = {
      ...row,
      ...rest,
      ...(programs ? { programs: programs.create } : {}),
    };
    return row;
  };
  const prisma: any = {
    $extends(this: unknown) {
      return this;
    },
    externalSource: {
      findFirst: jest.fn(async () => row),
      findMany: jest.fn(async () => [row]),
      update: jest.fn(async ({ data }: any) => write(data)),
      updateMany: jest.fn(async ({ data }: any) => {
        write(data);
        return { count: 1 };
      }),
      groupBy: jest.fn(async () => []),
    },
    externalSourceCredential: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async () => ({})),
    },
    programState: { count: jest.fn(async () => 1) },
    // One link per program of the source: the sync must handle the source once.
    externalSourceProgram: {
      findMany: jest.fn(async () => [{ source: row }, { source: row }]),
    },
    $transaction: jest.fn(async (work: Promise<unknown>[]) =>
      Promise.all(work),
    ),
  };
  const metrics = new ManagedMetricsService();
  const record = jest.spyOn(metrics, 'recordExternalSource');
  const ingress = new ExternalSourceIngress(config);
  return {
    prisma,
    security,
    record,
    ingress,
    row: () => row,
    service: new ExternalSourcesService(
      prisma,
      config,
      security,
      metrics,
      ingress,
    ),
  };
}

describe('external source ingest', () => {
  beforeEach(() => {
    // Push inputs are not offered yet; their start and stop paths still hold.
    jest
      .spyOn(ExternalSourceIngress.prototype, 'enabled')
      .mockReturnValue(true);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('starts a WHIP source untranscoded and answers where to publish', async () => {
    const lk = livekit();
    const h = build();
    await expect(
      h.service.start('source-a', 'main', auth),
    ).resolves.toMatchObject({
      lifecycle: 'waiting',
      ingressId: 'in-1',
      participantIdentity: 'source-source-a',
      roomProgramId: 'main',
      publish: { url: 'https://ingress.example/w', streamKey: 'key-in-1' },
    });
    expect(lk.create).toHaveBeenCalledWith(
      IngressInput.WHIP_INPUT,
      expect.objectContaining({
        roomName: 'alcantara-main',
        participantIdentity: 'source-source-a',
        participantMetadata: JSON.stringify({
          kind: 'external-source',
          sourceId: 'source-a',
        }),
        enableTranscoding: false,
      }),
    );
    expect(h.record).toHaveBeenCalledWith('start', 'success');
  });

  it('answers the running ingress again, and refuses it for another program', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    await expect(
      h.service.start('source-a', 'main', auth),
    ).resolves.toMatchObject({ publish: { streamKey: 'key-in-1' } });
    await expect(h.service.start('source-a', 'second', auth)).rejects.toThrow(
      new ConflictException('SOURCE_IN_USE'),
    );
    expect(lk.create).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'complete'])(
    'replaces an ingress that ended in %s',
    async (phase) => {
      const lk = livekit();
      const h = build();
      await h.service.start('source-a', 'main', auth);
      lk.held.get('in-1').state.status = phase === 'error' ? 3 : 4;
      await expect(
        h.service.start('source-a', 'second', auth),
      ).resolves.toMatchObject({
        ingressId: 'in-2',
        roomProgramId: 'second',
      });
      expect(lk.remove).toHaveBeenCalledWith('in-1');
    },
  );

  it.each([
    ['rtmp', IngressInput.RTMP_INPUT],
    ['hls', IngressInput.URL_INPUT],
  ])('transcodes %s at the source profile', async (transport, input) => {
    const lk = livekit();
    const h = build({ transport, normalizationProfile: '1080p30' });
    jest
      .spyOn(h.security, 'resolvePullUrl')
      .mockResolvedValue('https://cdn.example/final.m3u8');
    const started = await h.service.start('source-a', 'main', auth);
    const [used, opts] = lk.create.mock.calls[0];
    expect(used).toBe(input);
    expect(opts.video?.encodingOptions).toEqual({ case: 'preset', value: 4 });
    expect(opts.audio).toBeDefined();
    expect(opts.url).toBe(
      transport === 'hls' ? 'https://cdn.example/final.m3u8' : undefined,
    );
    expect('publish' in started).toBe(transport === 'rtmp');
  });

  it('pulls an MP4 at 720p when no larger profile is asked', async () => {
    const lk = livekit();
    const h = build({ transport: 'mp4', normalizationProfile: 'passthrough' });
    jest.spyOn(h.security, 'resolvePullUrl').mockResolvedValue('https://x/y');
    await h.service.start('source-a', 'main', auth);
    expect(lk.create.mock.calls[0][1].video?.encodingOptions).toEqual({
      case: 'preset',
      value: 3,
    });
  });

  it.each(['whip', 'rtmp', 'srt'])(
    'refuses %s while its endpoint is not offered',
    async (transport) => {
      jest.mocked(ExternalSourceIngress.prototype.enabled).mockRestore();
      const lk = livekit();
      const h = build({ transport });
      await expect(h.service.start('source-a', 'main', auth)).rejects.toThrow(
        new ConflictException('SOURCE_TRANSPORT_NOT_ENABLED'),
      );
      expect(lk.create).not.toHaveBeenCalled();
      expect(h.record).toHaveBeenCalledWith('start', 'rejected');
    },
  );

  it('lets a running source be taken: the sync stores what LiveKit reports', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    const gate = () =>
      externalReadiness({ ...h.row(), revokedAt: null, programs: [{}] });
    const write = h.prisma.externalSource.updateMany;
    write.mockClear();
    lk.held.get('in-1')!.state!.status = 2;
    expect(gate()).toEqual({ ready: false, reason: 'source is not connected' });

    await h.service.syncStates();
    expect(gate()).toEqual({ ready: true });
    expect(h.row().lastConnectedAt).toBeInstanceOf(Date);
    expect(h.record).toHaveBeenCalledWith('sync', 'success');
    expect(h.prisma.externalSourceProgram.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          source: {
            ingressId: { not: null },
            lifecycle: { notIn: ['offline', 'revoked'] },
            revokedAt: null,
          },
        },
      }),
    );

    // Nothing changed and the connection was just recorded: nothing is written.
    await h.service.syncStates();
    expect(write).toHaveBeenCalledTimes(1);
    h.row().lastConnectedAt = new Date(Date.now() - 61_000);
    await h.service.syncStates();
    expect(write).toHaveBeenCalledTimes(2);

    lk.held.delete('in-1');
    write.mockResolvedValueOnce({ count: 0 });
    h.record.mockClear();
    await h.service.syncStates();
    expect(write).toHaveBeenLastCalledWith({
      where: { id: 'source-a', ingressId: 'in-1', revokedAt: null },
      data: { lifecycle: 'offline', health: 'unknown' },
    });
    // Another change won the row: nothing is counted.
    expect(h.record).not.toHaveBeenCalled();
  });

  it('keeps the stored state when LiveKit cannot be asked, and says so once', async () => {
    const lk = livekit();
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const h = build();
    await h.service.start('source-a', 'main', auth);
    lk.list.mockRejectedValue(new Error('livekit is away'));
    h.prisma.externalSource.updateMany.mockClear();
    warn.mockClear();
    await h.service.syncStates();
    await h.service.syncStates();
    expect(h.prisma.externalSource.updateMany).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalledWith('sync', 'failure');
    expect(warn).toHaveBeenCalledTimes(1);

    h.prisma.externalSourceProgram.findMany.mockResolvedValueOnce([]);
    lk.list.mockClear();
    await h.service.syncStates();
    expect(lk.list).not.toHaveBeenCalled();
  });

  it('syncs on a timer between module start and stop, one pass at a time', async () => {
    jest.useFakeTimers();
    try {
      const h = build();
      let release!: () => void;
      h.prisma.externalSourceProgram.findMany.mockImplementation(
        () => new Promise((resolve) => (release = () => resolve([]))),
      );
      await h.service.onModuleInit();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(h.prisma.externalSourceProgram.findMany).toHaveBeenCalledTimes(1);
      release();
      await jest.advanceTimersByTimeAsync(5_000);
      expect(h.prisma.externalSourceProgram.findMany).toHaveBeenCalledTimes(2);
      release();
      h.service.onModuleDestroy();
      h.service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(h.prisma.externalSourceProgram.findMany).toHaveBeenCalledTimes(2);

      // A standby that stops before it is made active never starts the timer.
      let activate!: () => void;
      const standby = new ExternalSourcesService(
        h.prisma,
        new ConfigService({}),
        h.security,
        new ManagedMetricsService(),
        h.ingress,
        {
          whenActive: (start: () => void) =>
            new Promise<void>((resolve) => {
              activate = () => {
                start();
                resolve();
              };
            }),
        } as never,
      );
      const started = standby.onModuleInit();
      standby.onModuleDestroy();
      activate();
      await started;
      await jest.advanceTimersByTimeAsync(10_000);
      expect(h.prisma.externalSourceProgram.findMany).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a revoked source and a program it is not assigned to', async () => {
    livekit();
    const revoked = build({ revokedAt: new Date() });
    await expect(
      revoked.service.start('source-a', 'main', auth),
    ).rejects.toThrow(new ConflictException('SOURCE_REVOKED'));
    await expect(revoked.service.stop('source-a', auth)).rejects.toThrow(
      new ConflictException('SOURCE_REVOKED'),
    );
    await expect(
      build().service.start('source-a', 'other', auth),
    ).rejects.toThrow(BadRequestException);
  });

  it('answers INGRESS_UNAVAILABLE without LiveKit or its Ingress', async () => {
    const lk = livekit();
    const unconfigured = build(
      {},
      { LIVEKIT_WS_URL: '', LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' },
    );
    await expect(
      unconfigured.service.start('source-a', 'main', auth),
    ).rejects.toThrow(new ServiceUnavailableException('INGRESS_UNAVAILABLE'));
    lk.create.mockRejectedValue(
      new Error('ingress not connected (redis required) wss://secret.example'),
    );
    await expect(
      build().service.start('source-a', 'main', auth),
    ).rejects.toThrow(new ServiceUnavailableException('INGRESS_UNAVAILABLE'));
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      'ingress start failed: ingress not connected (redis required) [address]',
    );
    lk.create.mockRejectedValue('plain failure');
    await expect(
      build().service.start('source-a', 'main', auth),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('removes the ingress it made when the source changed meanwhile', async () => {
    const lk = livekit();
    const h = build();
    h.prisma.externalSource.updateMany.mockResolvedValue({ count: 0 });
    await expect(h.service.start('source-a', 'main', auth)).rejects.toThrow(
      new ConflictException('SOURCE_CHANGED'),
    );
    expect(lk.remove).toHaveBeenCalledWith('in-1');
    expect(h.prisma.externalSource.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'source-a',
          teamId: 1,
          revokedAt: null,
          ingressId: null,
        },
      }),
    );
  });

  it('reads follow LiveKit, and keep the stored state when it cannot be asked', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    for (const [status, lifecycle, health] of [
      [1, 'provisioning', 'unknown'],
      [2, 'connected', 'healthy'],
      [3, 'degraded', 'unavailable'],
      [4, 'offline', 'unknown'],
      [9, 'degraded', 'unavailable'],
    ] as const) {
      lk.held.get('in-1').state.status = status;
      await expect(h.service.get('source-a', auth)).resolves.toMatchObject({
        lifecycle,
        health,
        roomProgramId: 'main',
      });
    }
    lk.held.get('in-1').state = undefined;
    lk.held.get('in-1').roomName = 'alcantara-elsewhere';
    await expect(h.service.list(auth)).resolves.toMatchObject([
      { lifecycle: 'waiting', roomProgramId: null },
    ]);
    lk.list.mockRejectedValue(new Error('down'));
    await expect(h.service.get('source-a', auth)).resolves.toMatchObject({
      lifecycle: 'waiting',
      ingressId: 'in-1',
      roomProgramId: null,
    });
    lk.list.mockResolvedValue([]);
    await expect(h.service.get('source-a', auth)).resolves.toMatchObject({
      lifecycle: 'offline',
      ingressId: null,
      participantIdentity: null,
    });
  });

  it('shows the stored state where LiveKit is not configured', async () => {
    const lk = livekit();
    const h = build(
      { ingressId: 'in-9', lifecycle: 'connected' },
      { LIVEKIT_WS_URL: '', LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' },
    );
    await expect(h.service.get('source-a', auth)).resolves.toMatchObject({
      lifecycle: 'connected',
      ingressId: 'in-9',
    });
    expect(lk.list).not.toHaveBeenCalled();
  });

  it('stops a running source, and stopping a stopped one changes nothing', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    lk.held.clear();
    await expect(h.service.stop('source-a', auth)).resolves.toMatchObject({
      lifecycle: 'offline',
      ingressId: null,
    });
    expect(lk.remove).toHaveBeenCalledWith('in-1');
    await h.service.stop('source-a', auth);
    expect(lk.remove).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith('stop', 'success');
  });

  it('fails a stop, and keeps the row, when the ingress cannot be removed', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    lk.remove.mockRejectedValue(new Error('timeout'));
    await expect(h.service.stop('source-a', auth)).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(h.service.revoke('source-a', auth)).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(h.row().ingressId).toBe('in-1');
  });

  it.each(['revoke', 'rotateCredential'] as const)(
    '%s removes the running ingress first',
    async (operation) => {
      const lk = livekit();
      const h = build();
      await h.service.start('source-a', 'main', auth);
      await h.service[operation]('source-a', auth);
      expect(lk.remove).toHaveBeenCalledWith('in-1');
    },
  );

  it('keeps a running source through a rename or a program list that keeps its room', async () => {
    const lk = livekit();
    const h = build();
    await h.service.start('source-a', 'main', auth);
    await h.service.update('source-a', { name: 'Gate' }, auth);
    await h.service.update('source-a', { programIds: ['main'] }, auth);
    expect(lk.remove).not.toHaveBeenCalled();
    expect(h.row().ingressId).toBe('in-1');
  });

  it.each([[{ programIds: ['second'] }], [{ transportConfig: {} }]])(
    'stops a running source whose update is %j',
    async (body) => {
      const lk = livekit();
      const h = build();
      await h.service.start('source-a', 'main', auth);
      await h.service.update('source-a', body, auth);
      expect(lk.remove).toHaveBeenCalledWith('in-1');
      expect(h.row()).toMatchObject({ ingressId: null, lifecycle: 'offline' });
    },
  );
});

describe('ExternalSourceIngress address', () => {
  it('prefers the API address and is unconfigured without one', () => {
    const configured = new ExternalSourceIngress(
      new ConfigService({
        LIVEKIT_API_URL: 'http://livekit:7880',
        LIVEKIT_API_KEY: 'k',
        LIVEKIT_API_SECRET: 's',
      }),
    );
    expect(configured.configured()).toBe(true);
    expect(new ExternalSourceIngress(new ConfigService({})).configured()).toBe(
      false,
    );
    expect(
      new ExternalSourceIngress(
        new ConfigService({ LIVEKIT_WS_URL: 'ws://livekit:7880' }),
      ).configured(),
    ).toBe(false);
  });

  it('falls back to Object paramtypes when the config class is undefined at decoration time', () => {
    jest.isolateModules(() => {
      jest.doMock('@nestjs/config', () => ({ ConfigService: undefined }));
      const { ExternalSourceIngress: Isolated } = jest.requireActual<{
        ExternalSourceIngress: object;
      }>('./external-source.ingress');
      expect(Reflect.getMetadata('design:paramtypes', Isolated)).toEqual([
        Object,
      ]);
      jest.dontMock('@nestjs/config');
    });
  });

  it('needs the secret too, and offers pulled HLS and MP4 only', () => {
    const ingress = new ExternalSourceIngress(
      new ConfigService({
        LIVEKIT_API_URL: 'http://livekit:7880',
        LIVEKIT_API_KEY: 'k',
      }),
    );
    expect(ingress.configured()).toBe(false);
    expect(
      ['hls', 'mp4', 'whip', 'rtmp', 'srt'].filter((t) => ingress.enabled(t)),
    ).toEqual(['hls', 'mp4']);
  });

  it('treats a gone ingress as deleted whatever LiveKit throws', async () => {
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest
      .spyOn(IngressClient.prototype, 'deleteIngress')
      .mockRejectedValue('ingress does not exist');
    await expect(
      new ExternalSourceIngress(
        new ConfigService({
          LIVEKIT_API_URL: 'http://livekit:7880',
          LIVEKIT_API_KEY: 'k',
          LIVEKIT_API_SECRET: 's',
        }),
      ).delete('in-1'),
    ).resolves.toBeUndefined();
    jest.restoreAllMocks();
  });
});

describe('pull address resolution', () => {
  const security = new ExternalSourceSecurity(new ConfigService({}));
  const names = {
    'cdn.example': [PUBLIC],
    'edge.example': [PUBLIC],
    'inside.example': ['10.0.0.1'],
  };
  afterEach(() => jest.restoreAllMocks());

  it('answers the address after its redirects, reading one byte', async () => {
    const deps = scriptedTransport(names, {
      'cdn.example/a.mp4': {
        status: 302,
        headers: { location: 'https://edge.example/b.mp4' },
      },
      'edge.example/b.mp4': { status: 206, body: Buffer.from('x') },
    });
    jest
      .spyOn(security, 'validatePullUrl')
      .mockResolvedValue('https://cdn.example/a.mp4');
    await expect(
      security.resolvePullUrl('https://cdn.example/a.mp4', 'mp4', deps),
    ).resolves.toBe('https://edge.example/b.mp4');
    expect(deps.sent[0].headers.range).toBe('bytes=0-0');
  });

  it('refuses a redirect to a private address', async () => {
    const deps = scriptedTransport(names, {
      'cdn.example/a.m3u8': {
        status: 302,
        headers: { location: 'https://inside.example/metadata' },
      },
    });
    jest
      .spyOn(security, 'validatePullUrl')
      .mockResolvedValue('https://cdn.example/a.m3u8');
    await expect(
      security.resolvePullUrl('https://cdn.example/a.m3u8', 'hls', deps),
    ).rejects.toThrow(/private, local or reserved network/);
  });

  it('has no redirects to follow for SRT', async () => {
    await expect(
      security.resolvePullUrl(`srt://${PUBLIC}:9000`, 'srt'),
    ).resolves.toBe(`srt://${PUBLIC}:9000`);
  });

  // Ingress fails when a stream changes quality, so one variant is pulled.
  it('keeps the address it followed when an HLS playlist offers no variants', async () => {
    const deps = scriptedTransport(names, {
      'cdn.example/live/one.m3u8': {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        body: Buffer.from('#EXTM3U\n#EXTINF:6,\na.ts'),
      },
    });
    jest
      .spyOn(security, 'validatePullUrl')
      .mockImplementation((value) => Promise.resolve(value as string));
    const url = 'https://cdn.example/live/one.m3u8';
    await expect(security.resolvePullUrl(url, 'hls', deps)).resolves.toBe(url);
  });

  it.each([
    [
      'no heights at 1080: up to 8 Mbit',
      1080,
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000\nbig.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=7000000\nfit.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nsmall.m3u8',
      'https://cdn.example/fit.m3u8',
    ],
    [
      'one height twice: the higher bandwidth',
      720,
      '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720\nrich.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nlean.m3u8',
      'https://cdn.example/rich.m3u8',
    ],
    [
      'a variant with no BANDWIDTH: it counts as the smallest',
      720,
      '#EXT-X-STREAM-INF:RESOLUTION=1280x720\nunstated.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5,RESOLUTION=1280x720\nstated.m3u8',
      'https://cdn.example/stated.m3u8',
    ],
  ])('chooses with %s', (_name, maxHeight, playlist, expected) => {
    expect(
      chooseHlsVariant(playlist, 'https://cdn.example/master.m3u8', maxHeight),
    ).toBe(expected);
  });

  it('pulls one variant of a multi-quality playlist, checked like any address', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=416x234',
      'low.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      'https://edge.example/mid.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
      'high.m3u8',
    ].join('\n');
    const deps = scriptedTransport(names, {
      'cdn.example/live/master.m3u8': {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        body: Buffer.from(master),
      },
      'edge.example/mid.m3u8': { status: 200, body: Buffer.from('x') },
      'cdn.example/live/high.m3u8': {
        status: 302,
        headers: { location: 'https://inside.example/high.m3u8' },
      },
    });
    jest
      .spyOn(security, 'validatePullUrl')
      .mockImplementation((value) => Promise.resolve(value as string));
    const url = 'https://cdn.example/live/master.m3u8';
    await expect(security.resolvePullUrl(url, 'hls', deps, 720)).resolves.toBe(
      'https://edge.example/mid.m3u8',
    );
    await expect(
      security.resolvePullUrl(url, 'hls', deps, 1080),
    ).rejects.toThrow(/private, local or reserved network/);
  });

  it.each([
    ['segments, not variants', '#EXTM3U\n#EXTINF:6,\na.ts', null],
    [
      'a separate audio rendition',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8',
      null,
    ],
    [
      'no heights: the best within the bandwidth, never audio alone',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="avc1.x"\nbig.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.x"\nfit.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=40000,CODECS="mp4a.40.2"\naudio.m3u8',
      'https://cdn.example/fit.m3u8',
    ],
    [
      'everything too big: the smallest',
      '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=3840x2160\nuhd.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nfhd.m3u8',
      'https://cdn.example/fhd.m3u8',
    ],
    [
      'no usable variant',
      '#EXT-X-STREAM-INF:BANDWIDTH=1\n#only a comment',
      null,
    ],
  ])('chooses from %s', (_name, playlist, expected) => {
    expect(
      chooseHlsVariant(playlist, 'https://cdn.example/master.m3u8', 720),
    ).toBe(expected);
  });
});
