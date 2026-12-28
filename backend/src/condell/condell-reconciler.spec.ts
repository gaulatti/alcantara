import { CapabilityDetector } from './capability-detector';
import {
  CondellReconciler,
  RECONCILER_RETRY_MS,
  renewalIntervalMs,
  type OnAirSource,
  type ServiceTokenSource,
} from './condell-reconciler';
import {
  COPACABANA_INGEST,
  FIXTURE_SERVICE_TOKEN,
  FakeCondell,
  TV_ENDPOINTS,
  fakeClock,
  fakeLog,
  fifthBellManifest,
  fullTvCapabilities,
  fullTvProgram,
} from './condell.testing';
import type { ProgramChain } from './order-plan';
import { CondellError } from './stream-control';
import { condellStreamId } from './stream-id';

const PUBLISH = {
  provider: 'aws-secretsmanager' as const,
  secret_id: 'alcantara/condell/publish-pat',
  field: 'token',
};

function build(
  options: {
    programs?: ProgramChain[];
    capabilities?: ReturnType<typeof fullTvCapabilities>;
    token?: () => Promise<string>;
  } = {},
) {
  const clock = fakeClock();
  const fake = new FakeCondell(options.capabilities ?? fullTvCapabilities());
  const log = fakeLog();
  const state: { programs: ProgramChain[] } = {
    programs: options.programs ?? [fullTvProgram()],
  };
  const source: OnAirSource = {
    list: jest.fn(() => Promise.resolve(state.programs)),
  };
  const tokenFn = jest.fn(
    options.token ?? (() => Promise.resolve(FIXTURE_SERVICE_TOKEN)),
  );
  const tokens: ServiceTokenSource = { token: tokenFn };
  const detector = new CapabilityDetector(fake.probe, clock.now);
  const make = () =>
    new CondellReconciler({
      source,
      endpoint: fake.endpoint,
      detector,
      tokens,
      publishRef: PUBLISH,
      now: clock.now,
      log,
    });
  return {
    clock,
    fake,
    log,
    state,
    tokens,
    tokenFn,
    reconciler: make(),
    make,
  };
}

const rolesApplied = (fake: FakeCondell) =>
  fake.applied.map((entry) => entry.order.role);

describe('CondellReconciler (alcantara#946-3, #946-4)', () => {
  it('applies deliver, distribute and render upstream first, with the service token, at the start generation', async () => {
    const { clock, fake, reconciler } = build();
    await reconciler.runDue();
    expect(rolesApplied(fake)).toEqual(['DELIVER', 'DISTRIBUTE', 'RENDER']);
    expect(fake.applied.map((entry) => entry.endpoint)).toEqual([
      TV_ENDPOINTS.copacabana,
      TV_ENDPOINTS.croccante,
      TV_ENDPOINTS.alana,
    ]);
    expect(new Set(fake.applied.map((entry) => entry.token))).toEqual(
      new Set([FIXTURE_SERVICE_TOKEN]),
    );
    for (const entry of fake.applied)
      expect(entry.order.generation).toBe(clock.now());
  });

  it.each([
    [
      'deliver only',
      {
        renderService: null,
        renderUrl: null,
        distributeUrl: null,
        externalTargets: [],
      },
      ['DELIVER'],
    ],
    [
      'distribute + deliver',
      { renderService: null, renderUrl: null, externalTargets: [] },
      ['DELIVER', 'DISTRIBUTE'],
    ],
    ['render + distribute + deliver', {}, ['DELIVER', 'DISTRIBUTE', 'RENDER']],
    [
      'render + deliver',
      { distributeUrl: null, externalTargets: [] },
      ['DELIVER', 'RENDER'],
    ],
  ] as const)(
    'sends exactly the orders of the %s subset',
    async (_name, overrides, roles) => {
      const { fake, reconciler } = build({
        programs: [fullTvProgram('subset.tv', { ...overrides } as never)],
      });
      await reconciler.runDue();
      expect(rolesApplied(fake)).toEqual(roles);
    },
  );

  it('keeps what each service answered to its last order, in signal order, with safe fields only', async () => {
    const { clock, fake, reconciler } = build();
    expect(reconciler.chainState('modoitaliano.tv')).toBeNull();
    fake.answers.set(TV_ENDPOINTS.alana, {
      state: 'LIVE',
      holder_principal_id: 'principal-1',
      lease_expires_at: '2026-12-28T03:00:00Z',
      outputs: [{ id: 'croccante', state: 'LIVE' }],
    });
    fake.answers.set(TV_ENDPOINTS.croccante, {
      state: 'LIVE',
      input_connected: true,
      outputs: [
        { id: 'copacabana', state: 'LIVE', last_error: '' },
        { id: 'youtube', state: 'FAILED', last_error: 'connection refused' },
      ],
    });
    fake.answers.set(TV_ENDPOINTS.copacabana, {
      state: 'WAITING_FOR_SIGNAL',
      input_connected: false,
      outputs: 'none' as never,
    });
    await reconciler.runDue();
    const programId = 'modoitaliano.tv';
    const at = new Date(clock.now()).toISOString();
    expect(reconciler.chainState(programId)).toEqual([
      {
        role: 'RENDER',
        endpoint: TV_ENDPOINTS.alana,
        generation: clock.now(),
        observedAt: at,
        state: 'LIVE',
        inputConnected: null,
        outputs: [{ id: 'croccante', state: 'LIVE', lastError: null }],
        error: null,
      },
      {
        role: 'DISTRIBUTE',
        endpoint: TV_ENDPOINTS.croccante,
        generation: clock.now(),
        observedAt: at,
        state: 'LIVE',
        inputConnected: true,
        outputs: [
          { id: 'copacabana', state: 'LIVE', lastError: null },
          { id: 'youtube', state: 'FAILED', lastError: 'connection refused' },
        ],
        error: null,
      },
      {
        role: 'DELIVER',
        endpoint: TV_ENDPOINTS.copacabana,
        generation: clock.now(),
        observedAt: at,
        state: 'WAITING_FOR_SIGNAL',
        inputConnected: false,
        outputs: [],
        error: null,
      },
    ]);
  });

  it("reports a refused or unanswered order as that role's error, and forgets the chain off air", async () => {
    const { fake, state, reconciler } = build();
    fake.refusals.set(
      TV_ENDPOINTS.alana,
      new CondellError('RESOURCE_EXHAUSTED', 'capacity'),
    );
    fake.refusals.set(
      TV_ENDPOINTS.croccante,
      new Error('socket closed') as never,
    );
    fake.answers.set(TV_ENDPOINTS.copacabana, { state: undefined as never });
    await reconciler.runDue();
    const chain = reconciler.chainState('modoitaliano.tv')!;
    expect(chain.map((role) => [role.role, role.state, role.error])).toEqual([
      ['RENDER', null, 'capacity'],
      ['DISTRIBUTE', null, 'error'],
      ['DELIVER', null, null],
    ]);
    state.programs = [];
    await reconciler.runDue();
    expect(reconciler.chainState('modoitaliano.tv')).toBeNull();
  });

  it('sends a program id that does not fit under its hashed stream id', async () => {
    const id = 'x'.repeat(200);
    const { fake, reconciler } = build({ programs: [fullTvProgram(id)] });
    await reconciler.runDue();
    expect(
      fake.applied.every(
        (entry) => entry.order.stream_id === condellStreamId(id),
      ),
    ).toBe(true);
    expect(fake.applied[0].order.stream_id).toMatch(/^p-[0-9a-f]{16}$/);
  });

  it('re-sends the orders within one renewal interval after a restart (fake clock)', async () => {
    const { clock, fake, reconciler, make } = build();
    await reconciler.runDue();
    const firstRun = fake.applied.length;
    expect(firstRun).toBe(3);

    // The process restarts: it holds nothing, so its first pass sends every order again.
    clock.advance(10_000);
    const restarted = make();
    const restartAt = clock.now();
    await restarted.runDue();

    expect(fake.applied.length - firstRun).toBe(3);
    expect(clock.now() - restartAt).toBeLessThanOrEqual(renewalIntervalMs(90));
    const beforeRestart = fake.applied[0].order.generation;
    expect(fake.applied[firstRun].order.generation).toBeGreaterThan(
      beforeRestart,
    );
  });

  it('renews every leaseSeconds/3, ten seconds apart at most, under the same generation', async () => {
    const { clock, fake, reconciler } = build();
    await reconciler.runDue();
    const generation = fake.applied[0].order.generation;
    expect(renewalIntervalMs(90)).toBe(10_000);
    expect(renewalIntervalMs(30)).toBe(10_000);
    expect(renewalIntervalMs(15)).toBe(5_000);

    clock.advance(9_999);
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(3);

    clock.advance(1);
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(6);
    expect(
      fake.applied
        .slice(3)
        .every((entry) => entry.order.generation === generation),
    ).toBe(true);
  });

  it('raises the generation when the chain changes, fencing the old orders', async () => {
    const { fake, reconciler, state } = build();
    await reconciler.runDue();
    const before = fake.applied[0].order.generation;

    state.programs = [fullTvProgram('modoitaliano.tv', { leaseSeconds: 120 })];
    await reconciler.runDue();

    expect(fake.applied).toHaveLength(6);
    expect(fake.applied[3].order.generation).toBe(before + 1);
    expect(fake.applied[3].order.lease_seconds).toBe(120);
  });

  it('deletes the orders downstream-first on the way off air, with the current generation', async () => {
    const { clock, fake, reconciler, state } = build();
    await reconciler.runDue();
    const generation = fake.applied[0].order.generation;

    state.programs = [];
    await reconciler.runDue();

    expect(fake.stopped.map((entry) => entry.endpoint)).toEqual([
      TV_ENDPOINTS.alana,
      TV_ENDPOINTS.croccante,
      TV_ENDPOINTS.copacabana,
    ]);
    for (const entry of fake.stopped) {
      expect(entry.generation).toBe(generation);
      expect(entry.streamId).toBe('modoitaliano.tv');
      expect(entry.token).toBe(FIXTURE_SERVICE_TOKEN);
    }
    expect(clock.now()).toBeGreaterThan(0);
  });

  it('stopping a program that was never applied does nothing', async () => {
    const { fake, reconciler } = build();
    await reconciler.stop('never.applied');
    expect(fake.stopped).toEqual([]);
  });

  it('a stream-claimed refusal raises a blocking alert and is never retried under another principal', async () => {
    const { clock, fake, log, reconciler, tokenFn } = build();
    fake.refusals.set(
      TV_ENDPOINTS.copacabana,
      new CondellError('FAILED_PRECONDITION', 'stream-claimed'),
    );
    await reconciler.runDue();

    const alerts = reconciler.blockingAlerts('modoitaliano.tv');
    expect(alerts).toEqual([
      {
        programId: 'modoitaliano.tv',
        streamId: 'modoitaliano.tv',
        role: 'DELIVER',
        endpoint: TV_ENDPOINTS.copacabana,
        reason: 'stream-claimed',
        blocking: true,
        raisedAt: clock.now(),
      },
    ]);
    expect(reconciler.blockingAlerts('another.program')).toEqual([]);
    expect(reconciler.blockingAlerts()).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('"outcome":"stream-claimed"'),
    );

    // The renewal does not send the claimed role again, and no other credential is ever used.
    clock.advance(renewalIntervalMs(90));
    await reconciler.runDue();
    expect(
      fake.applied.filter(
        (entry) => entry.endpoint === TV_ENDPOINTS.copacabana,
      ),
    ).toHaveLength(0);
    expect(new Set(fake.applied.map((entry) => entry.token))).toEqual(
      new Set([FIXTURE_SERVICE_TOKEN]),
    );
    expect(tokenFn).toHaveBeenCalled();
    expect(reconciler.blockingAlerts('modoitaliano.tv')).toHaveLength(1);
  });

  it('does not stop a claimed role when the program goes off air', async () => {
    const { fake, reconciler, state } = build();
    fake.refusals.set(
      TV_ENDPOINTS.copacabana,
      new CondellError('FAILED_PRECONDITION', 'stream-claimed'),
    );
    await reconciler.runDue();
    fake.refusals.clear();
    state.programs = [];
    await reconciler.runDue();
    expect(fake.stopped.map((entry) => entry.endpoint)).toEqual([
      TV_ENDPOINTS.alana,
      TV_ENDPOINTS.croccante,
    ]);
  });

  it('retries a failed apply after the retry interval, not after the lease', async () => {
    const { clock, fake, log, reconciler } = build();
    fake.refusals.set(
      TV_ENDPOINTS.croccante,
      new CondellError('FAILED_PRECONDITION', 'stale-generation'),
    );
    await reconciler.runDue();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"stale-generation"'),
    );
    expect(rolesApplied(fake)).toEqual(['DELIVER', 'RENDER']);

    fake.refusals.clear();
    clock.advance(RECONCILER_RETRY_MS - 1);
    await reconciler.runDue();
    expect(rolesApplied(fake)).toEqual(['DELIVER', 'RENDER']);

    clock.advance(1);
    await reconciler.runDue();
    expect(
      fake.applied.filter((entry) => entry.order.role === 'DISTRIBUTE'),
    ).toHaveLength(1);
  });

  it('logs a refusal without a contract reason as an error-coded failure', async () => {
    const { fake, log, reconciler } = build();
    fake.refusals.set(
      TV_ENDPOINTS.alana,
      new Error('socket hang up') as unknown as CondellError,
    );
    await reconciler.runDue();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"error"'),
    );
  });

  describe('legacy branch per role (capability detection)', () => {
    it('render: an Alana endpoint that is not condell is not sent to; it stays on the legacy path', async () => {
      const capabilities = fullTvCapabilities();
      capabilities[TV_ENDPOINTS.alana] = 'down' as never;
      const { fake, log, reconciler } = build({ capabilities });
      await reconciler.runDue();
      expect(rolesApplied(fake)).toEqual(['DELIVER', 'DISTRIBUTE']);
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"legacy"'),
      );
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining('"role":"RENDER"'),
      );
    });

    it('distribute: a Croccante endpoint that is not condell stays legacy, and render has no ingest to hand to', async () => {
      const capabilities = fullTvCapabilities();
      capabilities[TV_ENDPOINTS.croccante] = 'down' as never;
      const { fake, log, reconciler } = build({ capabilities });
      await reconciler.runDue();
      expect(rolesApplied(fake)).toEqual(['DELIVER']);
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining('"role":"DISTRIBUTE"'),
      );
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('"reason":"no-ingest-url"'),
      );
    });

    it('deliver: a Copacabana endpoint that is not condell stays legacy, and distribute has no copacabana ingest', async () => {
      const capabilities = fullTvCapabilities();
      capabilities[TV_ENDPOINTS.copacabana] = 'down' as never;
      const { fake, log, reconciler } = build({ capabilities });
      await reconciler.runDue();
      expect(rolesApplied(fake)).toEqual([]);
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining('"role":"DELIVER"'),
      );
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('"role":"DISTRIBUTE"'),
      );
    });

    it('skips a web render of a radio-only program, and says so', async () => {
      const { fake, log, reconciler } = build({
        programs: [{ ...fullTvProgram(), type: 'radio' }],
      });
      await reconciler.runDue();
      expect(rolesApplied(fake)).toEqual(['DELIVER', 'DISTRIBUTE']);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('"reason":"no-template"'),
      );
    });
  });

  it('when the service token cannot be read, sends nothing, logs it, and retries after the retry interval', async () => {
    let fail = true;
    const { clock, fake, log, reconciler } = build({
      token: () =>
        fail
          ? Promise.reject(new Error('secrets unavailable'))
          : Promise.resolve(FIXTURE_SERVICE_TOKEN),
    });
    await reconciler.runDue();
    expect(fake.applied).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"token-unavailable"'),
    );

    fail = false;
    clock.advance(RECONCILER_RETRY_MS);
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(3);
  });

  it('when the token cannot be read at stop, logs the refusal and forgets the program', async () => {
    let fail = false;
    const { fake, log, reconciler, state } = build({
      token: () =>
        fail
          ? Promise.reject(new Error('secrets unavailable'))
          : Promise.resolve(FIXTURE_SERVICE_TOKEN),
    });
    await reconciler.runDue();
    fail = true;
    state.programs = [];
    await reconciler.runDue();
    expect(fake.stopped).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('"outcome":"failed"'),
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('"role":"RENDER"'),
    );
    // Forgotten: a later start is a fresh start with a higher generation.
    fail = false;
    state.programs = [fullTvProgram()];
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(6);
  });

  it('a refused stop is logged with its reason, and the roles after it are still stopped', async () => {
    const { fake, log, reconciler, state } = build();
    await reconciler.runDue();
    fake.stopRefusals.set(
      TV_ENDPOINTS.croccante,
      new CondellError('UNAVAILABLE', 'authorizer-unavailable'),
    );
    state.programs = [];
    await reconciler.runDue();
    expect(fake.stopped.map((entry) => entry.endpoint)).toEqual([
      TV_ENDPOINTS.alana,
      TV_ENDPOINTS.copacabana,
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"authorizer-unavailable"'),
    );
  });

  it('a stop of a refused stop with no contract reason is logged as a plain error', async () => {
    const { fake, log, reconciler, state } = build();
    await reconciler.runDue();
    fake.stopRefusals.set(
      TV_ENDPOINTS.alana,
      new Error('boom') as unknown as CondellError,
    );
    state.programs = [];
    await reconciler.runDue();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"error"'),
    );
  });

  it('every order log line carries streamId, role, generation and endpoint, and never the token', async () => {
    const { fake, log, reconciler, state } = build();
    await reconciler.runDue();
    state.programs = [];
    await reconciler.runDue();
    const lines = [
      ...log.info.mock.calls,
      ...log.warn.mock.calls,
      ...log.error.mock.calls,
    ].map((call) => String(call[0]));
    expect(lines.length).toBeGreaterThan(0);
    for (const text of lines) {
      expect(text).not.toContain(FIXTURE_SERVICE_TOKEN);
      expect(text).not.toContain('"key"');
      expect(text).not.toContain('secret');
      const record = JSON.parse(text);
      expect(record).toEqual(
        expect.objectContaining({ streamId: 'modoitaliano.tv' }),
      );
      if (record.event === 'condell.order' && record.outcome === 'applied') {
        expect(record).toEqual(
          expect.objectContaining({
            role: expect.stringMatching(/^(DELIVER|DISTRIBUTE|RENDER)$/),
            generation: expect.any(Number),
            endpoint: expect.stringMatching(/^https:/),
          }),
        );
      }
    }
    expect(fake.applied).toHaveLength(3);
    expect(COPACABANA_INGEST).toBeDefined();
  });

  it('a failure to list the programs on air propagates to the caller', async () => {
    const clock = fakeClock();
    const reconciler = new CondellReconciler({
      source: { list: async () => Promise.reject(new Error('database down')) },
      endpoint: () => {
        throw new Error('not used');
      },
      detector: new CapabilityDetector(
        () => Promise.reject(new Error('x')),
        clock.now,
      ),
      tokens: { token: () => Promise.resolve(FIXTURE_SERVICE_TOKEN) },
      publishRef: PUBLISH,
      now: clock.now,
      log: fakeLog(),
    });
    await expect(reconciler.runDue()).rejects.toThrow('database down');
  });

  describe('template page of the render (alcantara#951-1)', () => {
    const fifthBell = (
      manifest: ProgramChain['templateManifest'],
    ): ProgramChain => ({
      ...fullTvProgram('fifthbell', { externalTargets: [] }),
      templateManifest: manifest,
    });

    const renderWeb = (fake: FakeCondell) =>
      fake.applied
        .filter((entry) => entry.order.role === 'RENDER')
        .map((entry) => entry.order.render);

    it('sends the template page of a verified manifest as the RENDER web source, with no credential in it', async () => {
      const { fake, log, reconciler } = build({
        programs: [fifthBell(fifthBellManifest())],
      });
      await reconciler.runDue();
      expect(renderWeb(fake)).toEqual([
        expect.objectContaining({
          web: {
            url: 'https://cdn.fifthbell.com/html/program-releases/0.1.90/index.html?programId=fifthbell&apiBaseUrl=https%3A%2F%2Fapi.alcantara.gaulatti.com',
          },
        }),
      ]);
      const url = (renderWeb(fake)[0] as { web: { url: string } }).web.url;
      expect(url).not.toContain(FIXTURE_SERVICE_TOKEN);
      expect(url).not.toMatch(/token|secret|key/i);
      for (const call of [
        ...log.info.mock.calls,
        ...log.warn.mock.calls,
        ...log.error.mock.calls,
      ])
        expect(String(call[0])).not.toContain(FIXTURE_SERVICE_TOKEN);
    });

    it('raises the generation and re-sends RENDER when the manifest entrypointUrl changes, on the fake clock', async () => {
      const { clock, fake, reconciler, state } = build({
        programs: [fifthBell(fifthBellManifest())],
      });
      await reconciler.runDue();
      const before = fake.applied[0].order.generation;
      expect(rolesApplied(fake)).toEqual(['DELIVER', 'DISTRIBUTE', 'RENDER']);

      // Nothing is due for renewal: only the template changed, so the pass re-sends at once.
      clock.advance(1_000);
      const next =
        'https://cdn.fifthbell.com/html/program-releases/0.2.0/index.html';
      state.programs = [fifthBell(fifthBellManifest(next))];
      await reconciler.runDue();

      expect(rolesApplied(fake)).toEqual([
        'DELIVER',
        'DISTRIBUTE',
        'RENDER',
        'DELIVER',
        'DISTRIBUTE',
        'RENDER',
      ]);
      const reSent = fake.applied.slice(3);
      for (const entry of reSent)
        expect(entry.order.generation).toBeGreaterThan(before);
      expect(new Set(reSent.map((entry) => entry.order.generation)).size).toBe(
        1,
      );
      const render = reSent[2].order.render as { web: { url: string } };
      expect(render.web.url.startsWith(`${next}?`)).toBe(true);
      expect(render.web.url).toContain('programId=fifthbell');
    });

    it('does not re-send for an unchanged manifest before its renewal is due', async () => {
      const { clock, fake, reconciler } = build({
        programs: [fifthBell(fifthBellManifest())],
      });
      await reconciler.runDue();
      clock.advance(1_000);
      await reconciler.runDue();
      expect(fake.applied).toHaveLength(3);
    });

    it('sends the program page again once the template is no longer verified', async () => {
      const { fake, reconciler, state } = build({
        programs: [fifthBell(fifthBellManifest())],
      });
      await reconciler.runDue();
      state.programs = [fifthBell(null)];
      await reconciler.runDue();
      expect(fake.applied).toHaveLength(6);
      expect(renderWeb(fake)[renderWeb(fake).length - 1]).toEqual(
        expect.objectContaining({
          web: { url: 'https://alcantara.gaulatti.com/program/fifthbell' },
        }),
      );
    });
  });

  it('a reconcile with no chain roles at all sends nothing', async () => {
    const program = fullTvProgram('empty.chain', {
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      deliverUrl: null,
      externalTargets: [],
    });
    const { fake, reconciler } = build({ programs: [program] });
    await reconciler.runDue();
    expect(fake.applied).toEqual([]);
    expect(fake.probes).toEqual([]);
  });
});
