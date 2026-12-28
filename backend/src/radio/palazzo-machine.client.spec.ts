import {
  PalazzoMachineClient,
  PalazzoMachineError,
} from './palazzo-machine.client';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { RadioMetricsService } from './radio-metrics.service';

type FetchArgs = [string, { headers: Record<string, string>; body: string }];

const PROGRAM_ID = 'radio-1';
const BASE_URL = 'http://palazzo:3100';

function config(values: Record<string, string> = {}) {
  return {
    get: (key: string) =>
      ({
        NODE_ENV: 'test',
        PALAZZO_ALLOWED_URLS: BASE_URL,
        ...values,
      })[key],
  } as unknown as ConfigService;
}

function state(introProgramId = PROGRAM_ID) {
  return {
    schemaVersion: 1,
    instanceId: 'palazzo-a',
    bootId: 'boot-a',
    sequence: 7,
    availability: 'available',
    status: 'playing',
    liquidsoap: {
      running: true,
      connected: true,
      staleSince: null,
      lastSampleAt: '2026-08-25T12:00:00.000Z',
    },
    icecast: { connected: true },
    track: {
      playbackRequestId: 'song-1',
      title: 'Fictional song',
      artist: 'Fictional artist',
      coverUrl: null,
      url: 'https://media.example/song.mp3',
      startedAt: '2026-08-25T12:00:00.000Z',
    },
    intro: {
      playbackId: 'intro-1',
      parentPlaybackId: 'song-1',
      programId: introProgramId,
      playbackRequestId: 'song-1',
      url: 'https://media.example/intro.mp3',
      startedAt: '2026-08-25T12:00:00.000Z',
      status: 'playing',
    },
    positionSeconds: 4,
    remainingSeconds: 120,
    levels: {
      song: { rms: 0.2, peak: 0.4 },
      intro: { rms: 0.1, peak: 0.2 },
      instant: { rms: 0, peak: 0 },
      output: { rms: 0.2, peak: 0.4 },
    },
  };
}

describe('PalazzoMachineClient', () => {
  it('uses the global fetch implementation when Nest has no test transport provider', async () => {
    const module = await Test.createTestingModule({
      providers: [
        PalazzoMachineClient,
        { provide: ConfigService, useValue: config() },
        { provide: RadioMetricsService, useValue: new RadioMetricsService() },
      ],
    }).compile();

    expect(module.get(PalazzoMachineClient)).toBeInstanceOf(
      PalazzoMachineClient,
    );
  });

  it('fails construction without an allowlisted target', () => {
    expect(
      () =>
        new PalazzoMachineClient(
          config({ NODE_ENV: 'production', PALAZZO_ALLOWED_URLS: '' }),
          new RadioMetricsService(),
        ),
    ).toThrow('PALAZZO_ALLOWED_URLS must contain an approved URL');
  });

  it('retries an idempotent song command with the same scoped IDs', async () => {
    const fetchImpl = jest
      .fn<Promise<Response>, FetchArgs>()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({
          ok: true,
          playbackRequestId: 'song-1',
          duplicate: true,
        }),
      );
    const metrics = new RadioMetricsService();
    const client = new PalazzoMachineClient(config(), metrics, fetchImpl);

    const result = await client.playSong(BASE_URL, PROGRAM_ID, {
      playbackId: 'song-1',
      url: 'https://media.example/song.mp3',
      title: 'Fictional song',
    });

    expect(result).toEqual({ playbackRequestId: 'song-1', duplicate: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toBe('http://palazzo:3100/v1/programs/radio-1/playback/song');
      expect(new Headers(init.headers).get('Authorization')).toBeNull();
      expect(init.headers['Idempotency-Key']).toBe('song-1');
      expect(JSON.parse(init.body)).toEqual({
        song: {
          programId: PROGRAM_ID,
          playbackId: 'song-1',
          url: 'https://media.example/song.mp3',
          title: 'Fictional song',
        },
      });
    }
    expect(metrics.snapshot().machineRetries['song-play']).toBe(1);
    expect(metrics.snapshot().machineRequests['song-play:deduplicated']).toBe(
      1,
    );
  });

  it('sends a song and intro as one idempotent program-scoped command', async () => {
    const fetchImpl = jest.fn<Promise<Response>, FetchArgs>().mockResolvedValue(
      Response.json({
        ok: true,
        playbackRequestId: 'song-1',
        introPlaybackId: 'song-1:intro',
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl,
    );

    await expect(
      client.playSong(BASE_URL, PROGRAM_ID, {
        playbackId: 'song-1',
        url: 'https://media.example/song.mp3',
        intro: {
          playbackId: 'song-1:intro',
          url: 'https://media.example/intro.mp3',
          gain: 0.7,
        },
      }),
    ).resolves.toEqual({
      playbackRequestId: 'song-1',
      duplicate: false,
      introPlaybackId: 'song-1:intro',
    });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      song: {
        programId: PROGRAM_ID,
        playbackId: 'song-1',
        url: 'https://media.example/song.mp3',
      },
      intro: {
        programId: PROGRAM_ID,
        playbackId: 'song-1:intro',
        url: 'https://media.example/intro.mp3',
        gain: 0.7,
      },
    });
  });

  it('sends segue and loudness on the song command when provided', async () => {
    const fetchImpl = jest.fn<Promise<Response>, FetchArgs>().mockResolvedValue(
      Response.json({
        ok: true,
        playbackRequestId: 'song-1',
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl,
    );

    await client.playSong(BASE_URL, PROGRAM_ID, {
      playbackId: 'song-1',
      url: 'https://media.example/song.mp3',
      duration: 250,
      segue: {
        cueInSeconds: 0.35,
        cueOutSeconds: 211.0,
        fadeInSeconds: 0.0,
        fadeOutSeconds: 1.8,
        overlapSeconds: 2.5,
      },
      loudness: {
        integratedLufs: -9.8,
        truePeakDbtp: -0.4,
      },
    });

    const body: unknown = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body).toEqual({
      song: {
        programId: PROGRAM_ID,
        playbackId: 'song-1',
        url: 'https://media.example/song.mp3',
        segue: {
          cueInSeconds: 0.35,
          cueOutSeconds: 211.0,
          fadeInSeconds: 0.0,
          fadeOutSeconds: 1.8,
          overlapSeconds: 2.5,
        },
        loudness: {
          integratedLufs: -9.8,
          truePeakDbtp: -0.4,
        },
      },
    });
  });

  it('produces byte-identical request body when segue and loudness are absent', async () => {
    const fetchImpl = jest.fn<Promise<Response>, FetchArgs>().mockResolvedValue(
      Response.json({
        ok: true,
        playbackRequestId: 'song-1',
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl,
    );

    await client.playSong(BASE_URL, PROGRAM_ID, {
      playbackId: 'song-1',
      url: 'https://media.example/song.mp3',
      title: 'Track 1',
    });

    const rawBody = fetchImpl.mock.calls[0][1].body;
    expect(rawBody).toBe(
      JSON.stringify({
        song: {
          programId: PROGRAM_ID,
          playbackId: 'song-1',
          url: 'https://media.example/song.mp3',
          title: 'Track 1',
        },
      }),
    );
  });

  it('rejects invalid segue or loudness before issuing any request', async () => {
    const fetchImpl = jest.fn();
    const metrics = new RadioMetricsService();
    const client = new PalazzoMachineClient(config(), metrics, fetchImpl);

    const invalidCases: Array<{
      duration?: number;
      segue?: unknown;
      loudness?: unknown;
    }> = [
      { segue: null },
      { segue: 'not-an-object' },
      {
        segue: {
          cueInSeconds: NaN,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: -1,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: 10,
          cueOutSeconds: 5,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: 5,
          cueOutSeconds: 5,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        duration: 20,
        segue: {
          cueInSeconds: 0,
          cueOutSeconds: 25,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        duration: NaN,
        segue: {
          cueInSeconds: 0,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: 0,
          cueOutSeconds: 10,
          fadeInSeconds: -1,
          fadeOutSeconds: 0,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: 0,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: -1,
          overlapSeconds: 0,
        },
      },
      {
        segue: {
          cueInSeconds: 0,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: -1,
        },
      },
      {
        segue: {
          cueInSeconds: 2,
          cueOutSeconds: 10,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          overlapSeconds: 9,
        },
      },
      { loudness: null },
      { loudness: 'invalid' },
      { loudness: { integratedLufs: NaN, truePeakDbtp: 0 } },
      { loudness: { integratedLufs: -75, truePeakDbtp: 0 } },
      { loudness: { integratedLufs: 1, truePeakDbtp: 0 } },
      { loudness: { integratedLufs: -14, truePeakDbtp: 7 } },
    ];

    for (const testCase of invalidCases) {
      await expect(
        client.playSong(BASE_URL, PROGRAM_ID, {
          playbackId: 'song-test',
          url: 'https://media.example/song.mp3',
          duration: testCase.duration,
          segue: testCase.segue as never,
          loudness: testCase.loudness as never,
        }),
      ).rejects.toMatchObject({ reason: 'rejected' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(metrics.snapshot().machineRequests['song-play:rejected']).toBe(
      invalidCases.length,
    );
  });

  // gaulatti/alcantara#921: the instant's gainDb is serialised beside volume, and omitted when absent.
  it('serialises the instant gainDb with the volume, and no gainDb key when there is none', async () => {
    const sent: string[] = [];
    const fetchImpl = jest.fn((url: string, init: RequestInit) => {
      sent.push(init.body as string);
      return Promise.resolve(
        Response.json({ ok: true, playbackRequestId: 'instant-1' }),
      );
    });
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    const url = 'https://media.example/instant.mp3';
    await client.playInstant(BASE_URL, PROGRAM_ID, {
      playbackId: 'instant-1',
      url,
      volume: 0.5,
      gainDb: -6,
    });
    await client.playInstant(BASE_URL, PROGRAM_ID, {
      playbackId: 'instant-1',
      url,
      volume: 0.5,
    });

    expect(JSON.parse(sent[0])).toEqual({
      programId: PROGRAM_ID,
      playbackId: 'instant-1',
      url,
      volume: 0.5,
      gainDb: -6,
    });
    expect(JSON.parse(sent[1])).toEqual({
      programId: PROGRAM_ID,
      playbackId: 'instant-1',
      url,
      volume: 0.5,
    });
    expect(sent[1]).not.toContain('gainDb');
  });

  it.each([-24.01, 0.01, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses out-of-range instant gainDb %s before sending',
    async (gainDb) => {
      const fetchImpl = jest.fn();
      const client = new PalazzoMachineClient(
        config(),
        new RadioMetricsService(),
        fetchImpl as unknown as typeof fetch,
      );
      await expect(
        client.playInstant(BASE_URL, PROGRAM_ID, {
          playbackId: 'instant-1',
          url: 'https://media.example/instant.mp3',
          gainDb,
        }),
      ).rejects.toMatchObject({ reason: 'rejected', check: 'gainDb_range' });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('keeps a bounded Palazzo refusal message and status without exposing the sent body', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response('gainDb must be a number between -24 and 0', {
        status: 400,
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    const error = await client
      .playInstant(BASE_URL, PROGRAM_ID, {
        playbackId: 'instant-1',
        url: 'https://media.example/instant.mp3',
        gainDb: -6,
      })
      .catch((caught: unknown) => caught as PalazzoMachineError);
    expect(error).toMatchObject({
      status: 400,
      message: expect.stringContaining('gainDb must be a number'),
    });
    expect(error).toBeInstanceOf(PalazzoMachineError);
    expect(error.message.length).toBeLessThanOrEqual(240);
    expect(JSON.stringify(error)).not.toContain('instant-1');
    expect(fetchImpl.mock.calls[0][1].body).toContain('instant-1');
    expect(error.message).not.toContain('https://media.example');
  });

  it('normalizes a readiness refusal with a state suffix to fixed diagnostic text', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        new Response('Palazzo is not ready: preparing', { status: 400 }),
      );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    const error = await client
      .playInstant(BASE_URL, PROGRAM_ID, {
        playbackId: 'instant-1',
        url: 'https://media.example/instant.mp3',
        gainDb: 0,
      })
      .catch((caught: unknown) => caught as PalazzoMachineError);

    expect(error).toMatchObject({
      status: 400,
      message: 'Palazzo is not ready',
    });
  });

  it('normalizes a missing audio refusal without retaining response details', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response('No audio URL was provided: https://media.example/private', {
        status: 400,
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    const error = await client
      .playInstant(BASE_URL, PROGRAM_ID, {
        playbackId: 'instant-1',
        url: 'https://media.example/instant.mp3',
        gainDb: 0,
      })
      .catch((caught: unknown) => caught as PalazzoMachineError);

    expect(error).toMatchObject({
      status: 400,
      message: 'Instant audio is missing or unavailable',
    });
    expect(error.message).not.toContain('private');
  });

  it('does not retain arbitrary response text that could echo the request', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response('request url https://media.example/secret?token=abc', {
        status: 400,
      }),
    );
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    const error = await client
      .playInstant(BASE_URL, PROGRAM_ID, {
        playbackId: 'private-id',
        url: 'https://media.example/secret?token=abc',
        gainDb: 0,
      })
      .catch((caught: unknown) => caught as PalazzoMachineError);
    expect(error.status).toBe(400);
    expect(error.message).toBe('Palazzo returned an error response');
    expect(error.message).not.toContain('secret');
  });

  it('preserves an HTTP refusal status when its response body read fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('body read failed'));
      },
    });
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(new Response(body, { status: 409 }));
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    await expect(
      client.playInstant(BASE_URL, PROGRAM_ID, {
        playbackId: 'private-id',
        url: 'https://media.example/instant.mp3',
        gainDb: 0,
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'rejected' });
  });

  it('uses private program routes for instant, mixer, state, stop, and SSE', async () => {
    const fetchImpl = jest.fn((url: string, init: RequestInit) => {
      if (url.endsWith('/playback/instant')) {
        return Promise.resolve(
          Response.json({ ok: true, playbackRequestId: 'instant-1' }),
        );
      }
      if (url.endsWith('/playback/state'))
        return Promise.resolve(Response.json(state()));
      if (url.endsWith('/mixer')) {
        return Promise.resolve(
          Response.json({
            mainVolume: 1,
            songVolume: 0.8,
            instantVolume: 0.7,
            songMuted: false,
            instantMuted: false,
          }),
        );
      }
      if (url.endsWith('/playback/events')) {
        return Promise.resolve(
          new Response(new ReadableStream(), {
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        );
      }
      expect(init.method).toBe('POST');
      return Promise.resolve(Response.json({ ok: true }));
    });
    const client = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl as unknown as typeof fetch,
    );
    await client.playInstant(BASE_URL, PROGRAM_ID, {
      playbackId: 'instant-1',
      url: 'https://media.example/instant.mp3',
      volume: 0.5,
    });
    await client.stopSong(BASE_URL, PROGRAM_ID);
    await client.stopInstants(BASE_URL, PROGRAM_ID);
    await client.updateMixer(BASE_URL, PROGRAM_ID, {
      mainVolume: 1,
      songVolume: 0.8,
      instantVolume: 0.7,
      songMuted: false,
      instantMuted: false,
    });
    await client.getMixer(BASE_URL, PROGRAM_ID);
    expect((await client.getPlaybackState(BASE_URL, PROGRAM_ID)).sequence).toBe(
      7,
    );
    const controller = new AbortController();
    await client.connectEvents(
      BASE_URL,
      PROGRAM_ID,
      'boot-a:6',
      controller.signal,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(7);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toContain('/v1/programs/radio-1/');
      expect(new Headers(init.headers).get('Authorization')).toBeNull();
    }
    const eventCall = fetchImpl.mock.calls.at(-1);
    expect(new Headers(eventCall?.[1]?.headers).get('Last-Event-ID')).toBe(
      'boot-a:6',
    );
  });

  it('prepares an immutable filler and starts its exact version with ordered commands', async () => {
    const fetchImpl = jest.fn((url: string) => {
      if (url.endsWith('/fillers/filler-test'))
        return Promise.resolve(
          Response.json({
            version: 'filler-test',
            status: 'ready',
            ready: true,
          }),
        );
      if (url.endsWith('/automation/start'))
        return Promise.resolve(
          Response.json({
            lastSequence: 8,
            readiness: true,
            filler: { activeVersion: 'filler-test', ready: true },
          }),
        );
      return Promise.resolve(
        Response.json({
          lastSequence: 7,
          requestedState: 'stopped',
          actualState: 'stopped',
          filler: { activeVersion: null, ready: false },
        }),
      );
    });
    const metrics = new RadioMetricsService();
    const client = new PalazzoMachineClient(
      config(),
      metrics,
      fetchImpl as unknown as typeof fetch,
    );
    await client.prepareFiller(BASE_URL, PROGRAM_ID, 'filler-test', [
      {
        id: 'song-5',
        sha256: 'a'.repeat(64),
        downloadUrl: 'https://media.example/song.mp3',
      },
    ]);
    expect(
      (await client.getAutomation(BASE_URL, PROGRAM_ID)).lastSequence,
    ).toBe(7);
    await client.commandAutomation(
      BASE_URL,
      PROGRAM_ID,
      'start',
      8,
      'command-test',
      'filler-test',
    );
    const [url, options] = fetchImpl.mock.calls[2] as unknown as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(
      'http://palazzo:3100/v1/programs/radio-1/automation/start',
    );
    expect(options.headers['Idempotency-Key']).toBe('command-test');
    expect(options.headers['X-Command-Sequence']).toBe('8');
    expect(options.headers['X-Filler-Version']).toBe('filler-test');
    expect(metrics.render()).toContain(
      'alcantara_palazzo_machine_requests_total{operation="automation-start",result="success"} 1',
    );
  });

  it('fails closed for unauthorized, malformed, cross-program, and unapproved targets', async () => {
    const unauthorized = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      jest.fn().mockResolvedValue(new Response('{}', { status: 401 })),
    );
    await expect(
      unauthorized.getPlaybackState(BASE_URL, PROGRAM_ID),
    ).rejects.toMatchObject({
      reason: 'unauthorized',
    });

    const malformed = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      jest.fn().mockResolvedValue(Response.json({ status: 'playing' })),
    );
    await expect(
      malformed.getPlaybackState(BASE_URL, PROGRAM_ID),
    ).rejects.toMatchObject({
      reason: 'malformed',
    });

    const crossProgram = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      jest.fn().mockResolvedValue(Response.json(state('another-program'))),
    );
    await expect(
      crossProgram.getPlaybackState(BASE_URL, PROGRAM_ID),
    ).rejects.toMatchObject({
      reason: 'cross-program',
    });

    const fetchImpl = jest.fn();
    const restricted = new PalazzoMachineClient(
      config(),
      new RadioMetricsService(),
      fetchImpl,
    );
    await expect(
      restricted.getPlaybackState('https://attacker.example', PROGRAM_ID),
    ).rejects.toBeInstanceOf(PalazzoMachineError);
    await expect(
      restricted.getPlaybackState(BASE_URL, 'missing/program'),
    ).rejects.toMatchObject({ reason: 'rejected' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
