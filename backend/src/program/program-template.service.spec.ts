import {
  ProgramTemplateService,
  isPublicNetworkAddress,
  projectProgramTemplateSignal,
  projectProgramTemplateState,
  programTemplateChangeEffect,
  validateProgramTemplateManifest,
} from './program-template.service';

const manifest = {
  kind: 'alcantara.program-template',
  contractVersion: 1,
  id: 'fifthbell.live-program',
  name: 'Fifthbell Live Program',
  package: '@fifthbell/brokaw',
  bundleVersion: '0.1.65',
  schemaVersion: 1,
  entrypoint: 'index.html',
  capabilities: ['audio.playback', 'scene.configuration'],
  control: {
    protocol: 'alcantara.program.v1',
    transport: 'server-sent-events',
    snapshotPath: 'state',
    eventsPath: 'events',
    runtimeParameters: {
      programId: 'programId',
      apiBaseUrl: 'apiBaseUrl',
    },
    signals: ['program_state_snapshot', 'scene_change'],
  },
};

type TestableProgramTemplateService = ProgramTemplateService & {
  resolveHost: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<Array<{ address: string; family: number }>>;
  fetchManifest: typeof fetch;
};

describe('ProgramTemplateService', () => {
  it('normalizes the entrypoint and declared capabilities', () => {
    expect(
      validateProgramTemplateManifest(
        manifest,
        new URL(
          'https://cdn.fifthbell.com/html/program-releases/0.1.65/live-program-manifest.json',
        ),
      ),
    ).toMatchObject({
      id: 'fifthbell.live-program',
      entrypointUrl:
        'https://cdn.fifthbell.com/html/program-releases/0.1.65/index.html',
      capabilities: ['audio.playback', 'scene.configuration'],
    });
  });

  it('rejects missing capabilities and leaves out server-unknown signals', () => {
    expect(() =>
      validateProgramTemplateManifest(
        { ...manifest, capabilities: [] },
        new URL('https://cdn.example.test/manifest.json'),
      ),
    ).toThrow('capabilities must be a non-empty array');
    // An unknown signal is left out; without the snapshot signal the
    // template still cannot run (a required member is missing).
    expect(() =>
      validateProgramTemplateManifest(
        {
          ...manifest,
          control: { ...manifest.control, signals: ['dump_operator_state'] },
        },
        new URL('https://cdn.example.test/manifest.json'),
      ),
    ).toThrow('must accept program_state_snapshot');
    expect(
      validateProgramTemplateManifest(
        {
          ...manifest,
          control: {
            ...manifest.control,
            signals: ['program_state_snapshot', 'dump_operator_state'],
          },
        },
        new URL('https://cdn.example.test/manifest.json'),
      ).control.signals,
    ).toEqual(['program_state_snapshot']);
    expect(() =>
      validateProgramTemplateManifest(
        {
          ...manifest,
          control: { ...manifest.control, signals: ['scene_change'] },
        },
        new URL('https://cdn.example.test/manifest.json'),
      ),
    ).toThrow('must accept program_state_snapshot');
  });

  it('classifies private, loopback, documentation, and public addresses', () => {
    expect(isPublicNetworkAddress('127.0.0.1')).toBe(false);
    expect(isPublicNetworkAddress('10.0.0.8')).toBe(false);
    expect(isPublicNetworkAddress('169.254.169.254')).toBe(false);
    expect(isPublicNetworkAddress('203.0.113.8')).toBe(false);
    expect(isPublicNetworkAddress('::1')).toBe(false);
    expect(isPublicNetworkAddress('2001:db8::1')).toBe(false);
    expect(isPublicNetworkAddress('1.1.1.1')).toBe(true);
    expect(isPublicNetworkAddress('2606:4700:4700::1111')).toBe(true);
  });

  it('fetches a bounded JSON manifest after validating the destination', async () => {
    const metrics = { recordDependency: jest.fn() };
    const service = new ProgramTemplateService(metrics as never);
    const testable = service as TestableProgramTemplateService;
    testable.resolveHost = jest
      .fn()
      .mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    const fetchManifest = jest.fn().mockResolvedValue(
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    testable.fetchManifest = fetchManifest as unknown as typeof fetch;

    const result = await service.inspect(
      'https://cdn.fifthbell.com/templates/live-program-manifest.json',
    );

    expect(result.templateManifest.entrypointUrl).toBe(
      'https://cdn.fifthbell.com/templates/index.html',
    );
    expect(fetchManifest).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(metrics.recordDependency).toHaveBeenCalledWith(
      'program-template',
      'fetch',
      'success',
      expect.any(Number),
    );
  });

  it('rejects private manifest destinations before fetching', async () => {
    const metrics = { recordDependency: jest.fn() };
    const service = new ProgramTemplateService(metrics as never);
    const testable = service as TestableProgramTemplateService;
    const fetchManifest = jest.fn();
    testable.fetchManifest = fetchManifest as unknown as typeof fetch;

    await expect(
      service.inspect('https://169.254.169.254/template.json'),
    ).rejects.toThrow('public network address');
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(metrics.recordDependency).toHaveBeenCalledWith(
      'program-template',
      'fetch',
      'failure',
      expect.any(Number),
    );
  });

  it('stops reading a manifest that exceeds the response limit', async () => {
    const service = new ProgramTemplateService();
    const testable = service as TestableProgramTemplateService;
    testable.resolveHost = jest
      .fn()
      .mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    testable.fetchManifest = jest.fn().mockResolvedValue(
      new Response(Buffer.alloc(256 * 1024 + 1), {
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      service.inspect('https://cdn.fifthbell.com/templates/manifest.json'),
    ).rejects.toThrow('too large');
  });

  it('accepts only the Cronkite CDN publisher in production', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const service = new ProgramTemplateService();
    const testable = service as TestableProgramTemplateService;
    const fetchManifest = jest.fn();
    testable.fetchManifest = fetchManifest as unknown as typeof fetch;

    try {
      await expect(
        service.inspect('https://templates.example.test/manifest.json'),
      ).rejects.toThrow('not an approved program-template publisher');
      expect(fetchManifest).not.toHaveBeenCalled();
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('projects only renderer state and manifest-approved signal fields', () => {
    const validated = validateProgramTemplateManifest(
      manifest,
      new URL('https://cdn.fifthbell.com/template/manifest.json'),
    );
    const state = projectProgramTemplateState(
      {
        id: 7,
        programId: 'fifthbell',
        activeSceneId: 34,
        activeScene: {
          id: 34,
          name: 'Live',
          layoutId: 4,
          layout: {
            id: 4,
            name: 'Fifthbell',
            componentType: 'fifthbell',
            settings: '{}',
            internalOnly: 'hidden',
          },
          chyronText: null,
          metadata: '{}',
          internalOnly: 'hidden',
        },
        stagedSceneId: null,
        stagedScene: null,
        fadeToBlack: false,
        updatedAt: '2026-09-08T18:00:00.000Z',
        version: 8,
        songSequence: { privateQueue: true },
        templateManifest: validated,
      },
      validated,
    );

    expect(state).not.toHaveProperty('songSequence');
    expect(state).not.toHaveProperty('templateManifest');
    expect(state.activeScene).not.toHaveProperty('internalOnly');
    const activeScene = state.activeScene as {
      layout: Record<string, unknown>;
    };
    expect(activeScene.layout).not.toHaveProperty('internalOnly');

    expect(
      projectProgramTemplateSignal(
        {
          type: 'scene_change',
          programId: 'fifthbell',
          version: 9,
          transitionId: 'cut',
          state: { ...state, secret: 'hidden' },
          secret: 'hidden',
        },
        validated,
      ),
    ).toMatchObject({
      type: 'scene_change',
      schemaVersion: 1,
      version: 9,
      transitionId: 'cut',
    });
    expect(
      projectProgramTemplateSignal(
        { type: 'operator_snapshot', secret: 'hidden' },
        validated,
      ),
    ).toBeNull();
  });

  it('validates and registers a v2 fixture from a fictional origin listed in PROGRAM_TEMPLATE_ORIGINS', async () => {
    const v2Manifest = {
      kind: 'alcantara.program-template',
      contractVersion: 2,
      id: 'harbor-light.live-program',
      name: 'Harbor Light Live Program',
      package: '@harbor-light/template',
      bundleVersion: '1.0.0',
      schemaVersion: 2,
      entrypoint: 'index.html',
      capabilities: ['audio.playback', 'sequence.song'],
      control: {
        protocol: 'alcantara.program.v2',
        transport: 'server-sent-events',
        snapshotPath: 'state',
        eventsPath: 'events',
        runtimeParameters: {
          programId: 'harborLightTv',
          apiBaseUrl: 'apiBaseUrl',
        },
        signals: [
          'program_state_snapshot',
          'chyron_update',
          'fade_to_black',
          'song_playback_active',
          'song_playback_update',
          'song_queue_update',
          'audio_levels',
          'audience_interaction_draw_start',
          'audience_interaction_draw_end',
        ],
      },
    };

    const previousEnv = process.env.NODE_ENV;
    const previousOrigins = process.env.PROGRAM_TEMPLATE_ORIGINS;
    process.env.NODE_ENV = 'production';
    process.env.PROGRAM_TEMPLATE_ORIGINS = 'https://template.harborlight.test';

    try {
      const service = new ProgramTemplateService();
      const testable = service as TestableProgramTemplateService;
      testable.resolveHost = jest
        .fn()
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
      testable.fetchManifest = jest.fn().mockResolvedValue(
        new Response(JSON.stringify(v2Manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      // Fictional origin listed in secret validates and registers
      const registration = await service.inspect(
        'https://template.harborlight.test/live-manifest.json',
      );
      expect(registration.templateManifest.contractVersion).toBe(2);
      expect(registration.templateManifest.schemaVersion).toBe(2);
      expect(registration.templateManifest.control.protocol).toBe(
        'alcantara.program.v2',
      );

      // Unlisted origin is rejected in production
      await expect(
        service.inspect('https://unlisted.harborlight.test/live-manifest.json'),
      ).rejects.toThrow(
        'Template URL origin is not an approved program-template publisher',
      );
    } finally {
      process.env.NODE_ENV = previousEnv;
      process.env.PROGRAM_TEMPLATE_ORIGINS = previousOrigins;
    }
  });

  it('leaves out capabilities and signals outside the v2 schema enums while v1 validates as before', () => {
    const v2Base = {
      kind: 'alcantara.program-template',
      contractVersion: 2,
      id: 'harbor-light.live-program',
      name: 'Harbor Light Live Program',
      package: '@harbor-light/template',
      bundleVersion: '1.0.0',
      schemaVersion: 2,
      entrypoint: 'index.html',
      capabilities: ['audio.playback'],
      control: {
        protocol: 'alcantara.program.v2',
        transport: 'server-sent-events',
        snapshotPath: 'state',
        eventsPath: 'events',
        runtimeParameters: { programId: 'p', apiBaseUrl: 'u' },
        signals: ['program_state_snapshot'],
      },
    };
    const url = new URL('https://template.harborlight.test/manifest.json');

    expect(
      validateProgramTemplateManifest(
        { ...v2Base, capabilities: ['unsupported.capability'] },
        url,
      ).capabilities,
    ).toEqual([]);

    expect(
      validateProgramTemplateManifest(
        {
          ...v2Base,
          control: {
            ...v2Base.control,
            signals: ['program_state_snapshot', 'unsupported_signal'],
          },
        },
        url,
      ).control.signals,
    ).toEqual(['program_state_snapshot']);

    // v1 validates as before
    const v1Result = validateProgramTemplateManifest(
      manifest,
      new URL('https://cdn.fifthbell.com/t/manifest.json'),
    );
    expect(v1Result.contractVersion).toBe(1);
  });

  it('proves v1 SSE output is byte-identical and v2 projects the eight new signals', () => {
    const validatedV1 = validateProgramTemplateManifest(
      manifest,
      new URL('https://cdn.fifthbell.com/t/manifest.json'),
    );
    const signalEvent = {
      type: 'scene_change',
      programId: 'harbor-light-tv',
      version: 2,
      transitionId: 'cut',
      state: {
        id: 'hl-state',
        programId: 'harbor-light-tv',
        activeSceneId: 'sc-1',
        activeScene: {
          id: 'sc-1',
          name: 'Scene 1',
          layoutId: 'l-1',
          layout: {
            id: 'l-1',
            name: 'Layout 1',
            componentType: 'broadcast',
            settings: '{}',
          },
        },
        stagedSceneId: null,
        stagedScene: null,
        fadeToBlack: false,
        updatedAt: '2026-11-14T18:00:00.000Z',
        version: 2,
      },
    };

    const v1Projected = projectProgramTemplateSignal(signalEvent, validatedV1);
    expect(JSON.stringify(v1Projected)).toBe(
      JSON.stringify({
        type: 'scene_change',
        programId: 'harbor-light-tv',
        schemaVersion: 1,
        version: 2,
        transitionId: 'cut',
        state: {
          schemaVersion: 1,
          id: 'hl-state',
          programId: 'harbor-light-tv',
          activeSceneId: 'sc-1',
          activeScene: {
            id: 'sc-1',
            name: 'Scene 1',
            layoutId: 'l-1',
            layout: {
              id: 'l-1',
              name: 'Layout 1',
              componentType: 'broadcast',
              settings: '{}',
            },
            chyronText: null,
            metadata: null,
          },
          stagedSceneId: null,
          stagedScene: null,
          fadeToBlack: false,
          updatedAt: '2026-11-14T18:00:00.000Z',
          version: 2,
        },
      }),
    );

    // v2 registration projects new signals
    const validatedV2 = validateProgramTemplateManifest(
      {
        kind: 'alcantara.program-template',
        contractVersion: 2,
        id: 'harbor-light.live-program',
        name: 'Harbor Light Live Program',
        package: '@harbor-light/template',
        bundleVersion: '1.0.0',
        schemaVersion: 2,
        entrypoint: 'index.html',
        capabilities: ['audio.playback', 'sequence.song'],
        control: {
          protocol: 'alcantara.program.v2',
          transport: 'server-sent-events',
          snapshotPath: 'state',
          eventsPath: 'events',
          runtimeParameters: { programId: 'p', apiBaseUrl: 'u' },
          signals: [
            'program_state_snapshot',
            'chyron_update',
            'fade_to_black',
            'song_playback_active',
            'song_playback_update',
            'song_queue_update',
            'audio_levels',
            'audience_interaction_draw_start',
            'audience_interaction_draw_end',
          ],
        },
      },
      new URL('https://template.harborlight.test/manifest.json'),
    );

    // The show-wide look: v2 state only, absent when none is set; a v1 template never sees it.
    const lookState = { ...signalEvent.state, look: { showLogo: false } };
    expect(projectProgramTemplateState(lookState, validatedV2).look).toEqual({
      showLogo: false,
    });
    expect(
      projectProgramTemplateState(signalEvent.state, validatedV2),
    ).not.toHaveProperty('look');
    expect(
      projectProgramTemplateState({ ...lookState, look: {} }, validatedV2),
    ).not.toHaveProperty('look');
    expect(
      projectProgramTemplateState(lookState, validatedV1),
    ).not.toHaveProperty('look');

    const projectedChyron = projectProgramTemplateSignal(
      {
        type: 'chyron_update',
        programId: 'harbor-light-tv',
        version: 3,
        sceneId: 'sc-1',
        chyronText: 'Headline',
      },
      validatedV2,
    );
    expect(projectedChyron).toEqual({
      type: 'chyron_update',
      programId: 'harbor-light-tv',
      schemaVersion: 2,
      version: 3,
      sceneId: 'sc-1',
      chyronText: 'Headline',
    });

    // The same v2 signal on v1 registration returns null
    expect(
      projectProgramTemplateSignal(
        {
          type: 'chyron_update',
          programId: 'harbor-light-tv',
          version: 3,
          sceneId: 'sc-1',
          chyronText: 'Headline',
        },
        validatedV1,
      ),
    ).toBeNull();
  });

  describe('stable entrypoint', () => {
    const release = new URL(
      'https://cdn.fifthbell.com/html/program-releases/0.1.97/live-program-manifest.json',
    );
    const v2 = (extra: Record<string, unknown> = {}) => ({
      ...manifest,
      contractVersion: 2,
      schemaVersion: 2,
      control: { ...manifest.control, protocol: 'alcantara.program.v2' },
      ...extra,
    });

    it('renders the stable page when the manifest names one, so a release keeps the address', () => {
      const unknown = jest.fn();
      const validated = validateProgramTemplateManifest(
        v2({ stableEntrypoint: ' ../../program.html ' }),
        release,
        unknown,
      );
      expect(validated).toMatchObject({
        entrypoint: 'index.html',
        stableEntrypoint: '../../program.html',
        entrypointUrl: 'https://cdn.fifthbell.com/html/program.html',
      });
      expect(unknown).not.toHaveBeenCalled();
    });

    it('renders the entrypoint when no stable page is named, and ignores one on a v1 manifest', () => {
      const plain = validateProgramTemplateManifest(v2(), release);
      expect(plain.entrypointUrl).toBe(
        'https://cdn.fifthbell.com/html/program-releases/0.1.97/index.html',
      );
      expect(plain).not.toHaveProperty('stableEntrypoint');
      const v1 = validateProgramTemplateManifest(
        { ...manifest, stableEntrypoint: '../../program.html' },
        release,
      );
      expect(v1.entrypointUrl).toBe(
        'https://cdn.fifthbell.com/html/program-releases/0.1.97/index.html',
      );
      expect(v1).not.toHaveProperty('stableEntrypoint');
    });

    it.each([
      ['/program.html'],
      ['https://evil.test/program.html'],
      ['//evil.test/program.html'],
      ['..\\program.html'],
      ['../program.html?x=1'],
      ['../program.html#x'],
      [''],
      [7],
    ])('refuses the stable page %p', (stableEntrypoint) => {
      expect(() =>
        validateProgramTemplateManifest(v2({ stableEntrypoint }), release),
      ).toThrow(/stableEntrypoint/);
    });
  });

  describe('programTemplateChangeEffect', () => {
    const stored = (entrypointUrl: string, bundleVersion: string) =>
      ({
        ...manifest,
        entrypointUrl,
        bundleVersion,
      }) as never;

    it('is a restart when the page address changes, a reload for a new version, nothing otherwise', () => {
      const page = 'https://cdn.test/html/program.html';
      expect(
        programTemplateChangeEffect(stored(page, '1'), stored(page, '2')),
      ).toBe('reload');
      expect(
        programTemplateChangeEffect(stored(page, '1'), stored(page, '1')),
      ).toBe('none');
      expect(
        programTemplateChangeEffect(
          stored(page, '1'),
          stored('https://cdn.test/html/r/2/index.html', '2'),
        ),
      ).toBe('restart');
      expect(programTemplateChangeEffect(stored(page, '1'), null)).toBe(
        'restart',
      );
      expect(programTemplateChangeEffect(null, stored(page, '1'))).toBe(
        'restart',
      );
      expect(programTemplateChangeEffect(null, null)).toBe('none');
      expect(programTemplateChangeEffect({ broken: true }, null)).toBe('none');
    });
  });
});
