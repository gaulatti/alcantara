import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { GrpcStreamControlClient } from './grpc-stream-control.client';
import {
  CondellReconcilerScheduler,
  ProgramOnAirSource,
  PUBLISH_PAT_FIELD,
  PUBLISH_PAT_SECRET_ID,
  RECONCILER_TICK_MS,
  NO_CHAIN_DEFAULTS,
  SECRET_CACHE_MS,
  chainDefaultsFrom,
  SERVICE_PAT_SECRET_ID,
  SecretServiceToken,
  capabilitiesProbe,
  createCondellReconciler,
  defaultSecretReader,
  endpointClients,
  secretStringReader,
  verifiedRenderManifest,
} from './condell.providers';
import { CondellReconciler } from './condell-reconciler';
import { fakeClock, fifthBellManifest } from './condell.testing';

jest.mock('./grpc-stream-control.client', () => ({
  GrpcStreamControlClient: jest.fn().mockImplementation(() => ({
    capabilities: jest.fn(),
    apply: jest.fn(),
    stop: jest.fn(),
  })),
}));

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: jest.fn() })),
  GetSecretValueCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input })),
}));

describe('ProgramOnAirSource (alcantara#946-3)', () => {
  function prismaWith(
    states: unknown[],
    rows: unknown[],
    logs: unknown[] = [],
  ) {
    return {
      flightSequence: { findMany: jest.fn(() => Promise.resolve(logs)) },
      programState: { findMany: jest.fn(() => Promise.resolve(states)) },
      mediaChain: { findMany: jest.fn(() => Promise.resolve(rows)) },
    } as never;
  }

  it('lists the programs on air that have a chain, with their type and template', async () => {
    const prisma = prismaWith(
      [
        { programId: 'a', type: 'tv', templateUrl: 'https://t.example' },
        { programId: 'b', type: 'radio', templateUrl: null },
        { programId: 'c', type: 'both', templateUrl: null },
        { programId: 'd', type: 'tv', templateUrl: null },
      ],
      [
        chainRow('a'),
        chainRow('b', {
          renderService: 'palazzo',
          renderUrl: 'https://p.example',
          distributeUrl: null,
          deliverUrl: null,
          externalTargets: null,
        }),
        chainRow('c'),
      ],
      [{ id: 7 }],
    );
    const programs = await new ProgramOnAirSource(prisma).list();
    expect(
      programs.map((program) => [
        program.programId,
        program.type,
        program.templateUrl,
      ]),
    ).toEqual([
      ['a', 'tv', 'https://t.example'],
      ['b', 'radio', null],
      ['c', 'both', null],
    ]);
    expect(programs[1].chain.externalTargets).toEqual([]);
    expect(
      (prisma as unknown as { flightSequence: { findMany: jest.Mock } })
        .flightSequence.findMany,
    ).toHaveBeenCalledWith({
      where: { isRunning: true },
      select: { id: true },
    });
  });

  it('lists nothing and reads no chain when no program is on air', async () => {
    const prisma = prismaWith([], []);
    await expect(new ProgramOnAirSource(prisma).list()).resolves.toEqual([]);
    expect(
      (prisma as unknown as { mediaChain: { findMany: jest.Mock } }).mediaChain
        .findMany,
    ).not.toHaveBeenCalled();
  });

  it('reads only the chains of programs that opted in to broadcasting', async () => {
    const prisma = prismaWith(
      [{ programId: 'a', type: 'tv', templateUrl: null }],
      [],
    );
    await new ProgramOnAirSource(prisma).list();
    expect(
      (prisma as unknown as { mediaChain: { findMany: jest.Mock } }).mediaChain
        .findMany,
    ).toHaveBeenCalledWith({
      where: { programId: { in: ['a'] }, broadcast: true },
    });
  });

  it('fills the hops an opted-in chain leaves empty from the configured defaults', async () => {
    const defaults = chainDefaultsFrom(
      (key) =>
        ({
          CONDELL_DEFAULT_RENDER_SERVICE: 'alana',
          CONDELL_DEFAULT_RENDER_URL: 'https://alana.example',
          CONDELL_DEFAULT_DISTRIBUTE_URL: 'https://croccante.example',
          CONDELL_DEFAULT_DELIVER_URL: ' https://copacabana.example ',
        })[key],
    );
    const prisma = prismaWith(
      [
        { programId: 'fifthbell', type: 'tv', templateUrl: null },
        { programId: 'own', type: 'tv', templateUrl: null },
      ],
      [
        chainRow('fifthbell', {
          renderService: null,
          renderUrl: null,
          distributeUrl: null,
          deliverUrl: null,
        }),
        chainRow('own', {
          renderService: 'palazzo',
          renderUrl: 'https://p.example',
          distributeUrl: null,
        }),
      ],
    );
    const [fifthbell, own] = await new ProgramOnAirSource(
      prisma,
      defaults,
    ).list();
    expect(fifthbell.chain).toMatchObject({
      renderService: 'alana',
      renderUrl: 'https://alana.example',
      distributeUrl: 'https://croccante.example',
      deliverUrl: 'https://copacabana.example',
    });
    // A stored hop wins over the default; the render service travels with its own URL.
    expect(own.chain).toMatchObject({
      renderService: 'palazzo',
      renderUrl: 'https://p.example',
      distributeUrl: 'https://croccante.example',
    });
  });

  it('has no defaults when none are configured', () => {
    expect(chainDefaultsFrom(() => undefined)).toEqual(NO_CHAIN_DEFAULTS);
    expect(
      chainDefaultsFrom((key) =>
        key === 'CONDELL_DEFAULT_RENDER_SERVICE' ? 'other' : undefined,
      ).renderService,
    ).toBeNull();
  });

  it('maps a verified template manifest into the program, and reads the manifest columns (alcantara#951-1)', async () => {
    const manifest = fifthBellManifest();
    const prisma = prismaWith(
      [
        {
          programId: 'fifthbell',
          type: 'tv',
          templateUrl: 'https://cdn.fifthbell.com/manifest.json',
          templateManifest: { ...manifest, extra: 'ignored' },
          templateVerifiedAt: new Date('2026-12-01T00:00:00Z'),
        },
      ],
      [chainRow('fifthbell')],
      [{ id: 7 }],
    );
    const [program] = await new ProgramOnAirSource(prisma).list();
    expect(program.templateManifest).toEqual(manifest);
    expect(program.templateUrl).toBe('https://cdn.fifthbell.com/manifest.json');
    expect(
      (prisma as unknown as { programState: { findMany: jest.Mock } })
        .programState.findMany.mock.calls[0][0].select,
    ).toEqual({
      programId: true,
      type: true,
      templateUrl: true,
      templateManifest: true,
      templateVerifiedAt: true,
    });
  });

  it('maps no template manifest for a show whose template is not verified, or that has none', async () => {
    const manifest = fifthBellManifest();
    const prisma = prismaWith(
      [
        {
          programId: 'unverified',
          type: 'tv',
          templateManifest: manifest,
          templateVerifiedAt: null,
        },
        {
          programId: 'none',
          type: 'tv',
          templateManifest: null,
          templateVerifiedAt: new Date('2026-12-01T00:00:00Z'),
        },
        { programId: 'absent', type: 'tv', templateUrl: null },
      ],
      [chainRow('unverified'), chainRow('none'), chainRow('absent')],
    );
    const programs = await new ProgramOnAirSource(prisma).list();
    expect(programs.map((program) => program.templateManifest)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it.each([
    ['a non-object manifest', 'https://cdn.example/page'],
    ['a null manifest', null],
    [
      'no entrypoint',
      { control: { runtimeParameters: { programId: 'p', apiBaseUrl: 'a' } } },
    ],
    ['no control', { entrypointUrl: 'https://cdn.example/page' }],
    [
      'no runtime parameters',
      { entrypointUrl: 'https://cdn.example/page', control: {} },
    ],
    [
      'a null runtime parameters',
      {
        entrypointUrl: 'https://cdn.example/page',
        control: { runtimeParameters: null },
      },
    ],
    [
      'no programId parameter name',
      {
        entrypointUrl: 'https://cdn.example/page',
        control: { runtimeParameters: { apiBaseUrl: 'a' } },
      },
    ],
    [
      'an empty apiBaseUrl parameter name',
      {
        entrypointUrl: 'https://cdn.example/page',
        control: { runtimeParameters: { programId: 'p', apiBaseUrl: ' ' } },
      },
    ],
    [
      'a relative entrypoint',
      {
        entrypointUrl: '/program/fifthbell',
        control: { runtimeParameters: { programId: 'p', apiBaseUrl: 'a' } },
      },
    ],
    [
      'a non-web entrypoint',
      {
        entrypointUrl: 'javascript:alert(1)',
        control: { runtimeParameters: { programId: 'p', apiBaseUrl: 'a' } },
      },
    ],
  ])(
    'maps %s to no template manifest, so the render falls back to the program page',
    (_name, manifest) => {
      expect(
        verifiedRenderManifest(manifest, new Date('2026-12-01T00:00:00Z')),
      ).toBeNull();
    },
  );

  it('refuses a malformed manifest even when it is verified, and maps nothing without a verification time', () => {
    const valid = fifthBellManifest();
    expect(verifiedRenderManifest(valid, null)).toBeNull();
    expect(verifiedRenderManifest(undefined, new Date())).toBeNull();
    expect(verifiedRenderManifest(valid, new Date())).toEqual(valid);
  });

  it('gives a program with a stored chain but no state row nothing to send', async () => {
    const prisma = prismaWith(
      [{ programId: 'a', type: 'tv', templateUrl: null }],
      [],
    );
    await expect(new ProgramOnAirSource(prisma).list()).resolves.toEqual([]);
  });
});

function chainRow(programId: string, overrides: Record<string, unknown> = {}) {
  return {
    programId,
    renderService: 'alana',
    renderUrl: 'https://alana.example',
    distributeUrl: 'https://croccante.example',
    deliverUrl: 'https://copacabana.example',
    externalTargets: [],
    leaseSeconds: 90,
    ...overrides,
  };
}

describe('SecretServiceToken (alcantara#946-3)', () => {
  it('reads the secret once and keeps it for five minutes on the injected clock', async () => {
    const clock = fakeClock();
    const read = jest.fn(() => Promise.resolve('  fixture-service-token \n'));
    const tokens = new SecretServiceToken(
      read,
      SERVICE_PAT_SECRET_ID,
      clock.now,
    );
    await expect(tokens.token()).resolves.toBe('fixture-service-token');
    clock.advance(SECRET_CACHE_MS - 1);
    await tokens.token();
    expect(read).toHaveBeenCalledTimes(1);
    clock.advance(1);
    await tokens.token();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith('alcantara/condell/service-pat');
  });

  it('refuses an empty secret', async () => {
    const tokens = new SecretServiceToken(
      () => Promise.resolve('   '),
      SERVICE_PAT_SECRET_ID,
      fakeClock().now,
    );
    await expect(tokens.token()).rejects.toThrow('service token is empty');
  });
});

describe('secretStringReader and defaultSecretReader', () => {
  it('reads a secret string with GetSecretValue for the named secret', async () => {
    const send = jest.fn(() =>
      Promise.resolve({ SecretString: 'fixture-service-token' }),
    );
    const read = secretStringReader({ send } as never);
    await expect(read('alcantara/condell/service-pat')).resolves.toBe(
      'fixture-service-token',
    );
    expect(GetSecretValueCommand).toHaveBeenCalledWith({
      SecretId: 'alcantara/condell/service-pat',
    });
  });

  it('refuses a secret with no string value', async () => {
    const read = secretStringReader({
      send: () => Promise.resolve({}),
    } as never);
    await expect(read('x')).rejects.toThrow('secret has no string value');
  });

  it('builds the default reader on the SDK client, which is not called until a read', () => {
    const read = defaultSecretReader();
    expect(typeof read).toBe('function');
  });
});

describe('endpoint clients and probes', () => {
  beforeEach(() => jest.mocked(GrpcStreamControlClient).mockClear());

  it('keeps one client per endpoint, secure for https', () => {
    const clients = endpointClients();
    const a = clients('https://copacabana.example:443');
    const again = clients('https://copacabana.example:443');
    const b = clients('http://localhost:50051');
    expect(a).toBe(again);
    expect(a).not.toBe(b);
    expect(GrpcStreamControlClient).toHaveBeenCalledTimes(2);
    expect(GrpcStreamControlClient).toHaveBeenNthCalledWith(
      1,
      'copacabana.example',
      { secure: true },
    );
    expect(GrpcStreamControlClient).toHaveBeenNthCalledWith(
      2,
      'localhost:50051',
      { secure: false },
    );
  });

  it('probes an endpoint through its client Capabilities', async () => {
    const capabilities = jest.fn(() =>
      Promise.resolve({ contract: 'condell/v1', roles: ['RENDER' as const] }),
    );
    const probe = capabilitiesProbe(() => ({
      capabilities,
      apply: jest.fn(),
      stop: jest.fn(),
      listRecordings: jest.fn(),
      readRecording: jest.fn(),
    }));
    await expect(probe('https://alana.example')).resolves.toEqual({
      contract: 'condell/v1',
      roles: ['RENDER'],
    });
  });
});

describe('createCondellReconciler', () => {
  it('builds a reconciler whose publish reference comes from configuration, with defaults', () => {
    const config = {
      get: jest.fn(() => undefined),
    } as unknown as ConfigService;
    const reconciler = createCondellReconciler(config, {} as never, () =>
      Promise.resolve('x'),
    );
    expect(reconciler).toBeInstanceOf(CondellReconciler);
    expect(reconciler.blockingAlerts()).toEqual([]);
    expect(PUBLISH_PAT_SECRET_ID).toBe('alcantara/condell/publish-pat');
    expect(PUBLISH_PAT_FIELD).toBe('token');
  });

  it('reads the secret ids from configuration when they are set', () => {
    const values: Record<string, string> = {
      CONDELL_SERVICE_PAT_SECRET_ID: 'custom/service',
      CONDELL_PUBLISH_SECRET_ID: 'custom/publish',
      CONDELL_PUBLISH_SECRET_FIELD: 'pat',
    };
    const get = jest.fn((key: string) => values[key]);
    const config = { get } as unknown as ConfigService;
    expect(
      createCondellReconciler(config, {} as never, () => Promise.resolve('x')),
    ).toBeInstanceOf(CondellReconciler);
    expect(get).toHaveBeenCalledWith('CONDELL_PUBLISH_SECRET_FIELD');
  });

  it('logs through the Nest logger with the reconciler context', () => {
    const config = {
      get: jest.fn(() => undefined),
    } as unknown as ConfigService;
    const info = jest.spyOn(Logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const error = jest
      .spyOn(Logger, 'error')
      .mockImplementation(() => undefined);
    const reconciler = createCondellReconciler(config, {} as never, () =>
      Promise.resolve('x'),
    ) as unknown as {
      options: {
        log: {
          info(l: string): void;
          warn(l: string): void;
          error(l: string): void;
        };
      };
    };
    reconciler.options.log.info('a');
    reconciler.options.log.warn('b');
    reconciler.options.log.error('c');
    expect(info).toHaveBeenCalledWith('a', 'CondellReconciler');
    expect(warn).toHaveBeenCalledWith('b', 'CondellReconciler');
    expect(error).toHaveBeenCalledWith('c', undefined, 'CondellReconciler');
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });
});

describe('CondellReconcilerScheduler (alcantara#946-3)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const configWith = (value: string | undefined) =>
    ({ get: jest.fn(() => value) }) as unknown as ConfigService;

  it('does nothing while the flag is off (the default)', () => {
    const runDue = jest.fn(() => Promise.resolve(undefined));
    const reconciler = { runDue } as unknown as CondellReconciler;
    const scheduler = new CondellReconcilerScheduler(
      reconciler,
      configWith(undefined),
    );
    scheduler.onModuleInit();
    jest.advanceTimersByTime(RECONCILER_TICK_MS * 3);
    expect(runDue).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it('runs a pass at start and then every tick while the flag is on, and stops on destroy', () => {
    const runDue = jest.fn(() => Promise.resolve(undefined));
    const scheduler = new CondellReconcilerScheduler(
      { runDue } as unknown as CondellReconciler,
      configWith('true'),
    );
    scheduler.onModuleInit();
    expect(runDue).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(RECONCILER_TICK_MS);
    expect(runDue).toHaveBeenCalledTimes(2);
    scheduler.onModuleDestroy();
    jest.advanceTimersByTime(RECONCILER_TICK_MS * 2);
    expect(runDue).toHaveBeenCalledTimes(2);
  });

  it('logs a failed pass as a safe line and keeps the timer', async () => {
    const runDue = jest.fn(() =>
      Promise.reject(new TypeError('database down')),
    );
    const scheduler = new CondellReconcilerScheduler(
      { runDue } as unknown as CondellReconciler,
      configWith('true'),
    );
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    await scheduler.tick();
    expect(logged).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'condell.pass',
        outcome: 'failed',
        reason: 'TypeError',
      }),
    );
    logged.mockRestore();
    scheduler.onModuleDestroy();
  });

  it('names a non-error failure as a generic reason', async () => {
    const runDue = jest.fn(() =>
      Promise.reject('plain string' as unknown as Error),
    );
    const scheduler = new CondellReconcilerScheduler(
      { runDue } as unknown as CondellReconciler,
      configWith('true'),
    );
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    await scheduler.tick();
    expect(logged).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'condell.pass',
        outcome: 'failed',
        reason: 'error',
      }),
    );
    logged.mockRestore();
    scheduler.onModuleDestroy();
  });
});
