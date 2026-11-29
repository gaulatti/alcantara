import { PalazzoRadioTelemetryService } from './palazzo-telemetry.service';

// A loose view of the client options: tests feed the callbacks partial
// snapshots, events and statuses.
type ClientOpts = {
  programId: string;
  programType: string;
  palazzoUrl: string;
  callbacks: {
    onSnapshot: (programId: string, state: unknown) => void;
    onEvent: (programId: string, event: unknown) => void;
    onStatus: (programId: string, status: unknown) => void;
    validateInstance: (programId: string, instanceId: string) => string;
  };
};
type MockClient = {
  options: ClientOpts;
  start: jest.Mock;
  stop: jest.Mock;
  status: unknown;
  getStatus: jest.Mock;
};

const mockClients: MockClient[] = [];

jest.mock('./palazzo-program.client', () => ({
  PalazzoProgramClient: jest.fn().mockImplementation((options: ClientOpts) => {
    const client: MockClient = {
      options,
      start: jest.fn(),
      stop: jest.fn(),
      status: { programId: options.programId, degraded: false },
      getStatus: jest.fn(() => client.status),
    };
    mockClients.push(client);
    return client;
  }),
}));

function build() {
  const prisma = {
    radioSettings: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  const engine = {
    setPalazzoTelemetry: jest.fn(),
    registerRadioProgram: jest.fn(),
    handlePalazzoSnapshot: jest.fn(),
    handlePalazzoEvent: jest.fn(),
    handlePalazzoStatus: jest.fn(),
    isBumperSpot: jest.fn(() => false),
  };
  const metrics = {
    recordDegradedPrograms: jest.fn(),
    recordStaleTelemetryPrograms: jest.fn(),
    recordPalazzoConfigRejected: jest.fn(),
  };
  const machineClient = {
    validateBaseUrl: jest.fn((value: string) => `approved:${value}`),
  };
  const overlaps = {
    observe: jest.fn(),
    snapshot: jest.fn(),
    reset: jest.fn(),
  };
  const service = new PalazzoRadioTelemetryService(
    prisma as never,
    engine as never,
    metrics as never,
    machineClient as never,
    overlaps as never,
  );
  jest.spyOn(service['logger'], 'log').mockImplementation();
  jest.spyOn(service['logger'], 'error').mockImplementation();
  return { service, prisma, engine, metrics, machineClient, overlaps };
}

const setting = (
  programId: string,
  type: string,
  palazzoUrl: string | null,
) => ({
  palazzoUrl,
  programState: { programId, type },
});

describe('PalazzoRadioTelemetryService coverage', () => {
  beforeEach(() => {
    mockClients.length = 0;
  });
  afterEach(() => jest.restoreAllMocks());

  describe('onModuleInit / onModuleDestroy', () => {
    it('registers itself with the engine and starts only radio-capable programs with a url', async () => {
      const { service, prisma, engine } = build();
      prisma.radioSettings.findMany.mockResolvedValue([
        setting('r1', 'radio', 'http://a'),
        setting('b1', 'both', 'http://b'),
        setting('tv', 'tv', 'http://c'),
        setting('r2', 'radio', null),
      ]);
      await service.onModuleInit();
      expect(engine.setPalazzoTelemetry).toHaveBeenCalledWith(service);
      expect(prisma.radioSettings.findMany).toHaveBeenCalledWith({
        where: { enabled: true },
        select: {
          palazzoUrl: true,
          programState: { select: { programId: true, type: true } },
        },
      });
      expect(mockClients.map((c) => c.options.programId)).toEqual(['r1', 'b1']);
      expect(mockClients[0].options).toMatchObject({
        programType: 'radio',
        palazzoUrl: 'approved:http://a',
      });
      expect(mockClients[1].options.programType).toBe('both');
      expect(mockClients[0].start).toHaveBeenCalled();
      expect(engine.registerRadioProgram).toHaveBeenCalledTimes(2);
    });

    it('stops all clients and clears ownership on destroy', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findMany.mockResolvedValue([
        setting('r1', 'radio', 'http://a'),
      ]);
      await service.onModuleInit();
      mockClients[0].options.callbacks.validateInstance('r1', 'inst');
      service.onModuleDestroy();
      expect(mockClients[0].stop).toHaveBeenCalled();
      expect(service.listStatuses()).toEqual([]);
      // ownership cleared: another program may now claim the instance
      expect(
        mockClients[0].options.callbacks.validateInstance('other', 'inst'),
      ).toBe('ok');
    });
  });

  describe('startClient', () => {
    it('does not start a second client for the same program', async () => {
      const { service, prisma, engine } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      service['startClient']('r1', 'radio', 'http://a');
      expect(mockClients).toHaveLength(1);
      expect(engine.registerRadioProgram).toHaveBeenCalledTimes(1);
    });

    it('logs and skips when the palazzo url is not approved', async () => {
      const { service, prisma, engine, machineClient, metrics } = build();
      machineClient.validateBaseUrl.mockImplementation(() => {
        throw new Error('rejected');
      });
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://evil',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      expect(mockClients).toHaveLength(0);
      expect(engine.registerRadioProgram).not.toHaveBeenCalled();
      expect(Reflect.get(service['logger'], 'error')).toHaveBeenCalledWith(
        'Palazzo URL configuration rejected for r1',
      );
      expect(metrics.recordPalazzoConfigRejected).toHaveBeenCalledTimes(1);
    });

    it('wires client callbacks to the engine and status tracking', async () => {
      const { service, prisma, engine, metrics } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      const { callbacks } = mockClients[0].options;
      callbacks.onSnapshot('r1', { snap: 1 });
      expect(engine.handlePalazzoSnapshot).toHaveBeenCalledWith('r1', {
        snap: 1,
      });
      callbacks.onEvent('r1', { ev: 1 });
      expect(engine.handlePalazzoEvent).toHaveBeenCalledWith('r1', { ev: 1 });
      const status = { connection: 'connected', lastSnapshotAt: 'x' };
      callbacks.onStatus('r1', status);
      expect(engine.handlePalazzoStatus).toHaveBeenCalledWith('r1', status);
      expect(metrics.recordDegradedPrograms).toHaveBeenCalled();
    });
  });

  describe('program bus overlap check (gaulatti/alcantara#242)', () => {
    it('observes snapshots and events after the engine, asking about a spot before the engine forgets it', async () => {
      const { service, prisma, engine, overlaps } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      const { callbacks } = mockClients[0].options;

      const state = { status: 'playing', track: { playbackRequestId: 'a' } };
      callbacks.onSnapshot('r1', state);
      expect(overlaps.snapshot).toHaveBeenCalledWith('r1', state);
      expect(overlaps.snapshot.mock.invocationCallOrder[0]).toBeGreaterThan(
        engine.handlePalazzoSnapshot.mock.invocationCallOrder[0],
      );

      engine.isBumperSpot.mockReturnValueOnce(true);
      const spot = { type: 'instant.started', data: { playbackId: 'spot-1' } };
      callbacks.onEvent('r1', spot);
      expect(engine.isBumperSpot).toHaveBeenCalledWith('r1', 'spot-1');
      expect(engine.isBumperSpot.mock.invocationCallOrder[0]).toBeLessThan(
        engine.handlePalazzoEvent.mock.invocationCallOrder[0],
      );
      expect(overlaps.observe).toHaveBeenLastCalledWith('r1', spot, true);

      const track = { type: 'track.started', data: { playbackRequestId: 'b' } };
      callbacks.onEvent('r1', track);
      expect(engine.isBumperSpot).toHaveBeenCalledTimes(1);
      expect(overlaps.observe).toHaveBeenLastCalledWith('r1', track, false);
    });

    it('forgets the bus off the live event stream and when the client stops', async () => {
      const { service, prisma, overlaps } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      const { callbacks } = mockClients[0].options;
      callbacks.onStatus('r1', {
        connection: 'connected',
        lastSnapshotAt: 't',
      });
      expect(overlaps.reset).not.toHaveBeenCalled();
      callbacks.onStatus('r1', { connection: 'polling', lastSnapshotAt: 't' });
      expect(overlaps.reset).toHaveBeenCalledWith('r1');

      overlaps.reset.mockClear();
      prisma.radioSettings.findFirst.mockResolvedValue(null);
      await service.handleRadioSettingsChanged('r1');
      expect(overlaps.reset).toHaveBeenCalledWith('r1');
    });
  });

  describe('handleRadioSettingsChanged', () => {
    it('does nothing more when no enabled setting exists', async () => {
      const { service, prisma } = build();
      await service.handleRadioSettingsChanged('r1');
      expect(prisma.radioSettings.findFirst).toHaveBeenCalledWith({
        where: { enabled: true, programState: { programId: 'r1' } },
        select: {
          palazzoUrl: true,
          programState: { select: { type: true } },
        },
      });
      expect(mockClients).toHaveLength(0);
    });

    it('does not start non-radio programs', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'tv' },
      });
      await service.handleRadioSettingsChanged('r1');
      expect(mockClients).toHaveLength(0);
    });

    it('does not start without a palazzo url', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: '',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      expect(mockClients).toHaveLength(0);
    });

    it('restarts a running client, releasing its instance ownership', async () => {
      const { service, prisma, metrics } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      const first = mockClients[0];
      first.options.callbacks.validateInstance('r1', 'inst-1');
      first.options.callbacks.onStatus('r1', { degraded: false });
      await service.handleRadioSettingsChanged('r1');
      expect(first.stop).toHaveBeenCalled();
      expect(mockClients).toHaveLength(2);
      expect(metrics.recordStaleTelemetryPrograms).toHaveBeenCalled();
      // ownership of inst-1 was released, so another program can take it
      expect(
        mockClients[1].options.callbacks.validateInstance('r2', 'inst-1'),
      ).toBe('ok');
    });

    it('keeps ownership recorded for another program when stopping a client without an instance', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      await service.handleRadioSettingsChanged('r2');
      mockClients[1].options.callbacks.validateInstance('r2', 'shared');
      // r1 never validated, then force a stale mapping pointing at another owner
      service['instanceByProgram'].set('r1', 'shared');
      prisma.radioSettings.findFirst.mockResolvedValue(null);
      await service.handleRadioSettingsChanged('r1');
      expect(service['ownerByInstance'].get('shared')).toBe('r2');
    });
  });

  describe('validateInstance', () => {
    it('accepts, rejects conflicts and mismatches', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      await service.handleRadioSettingsChanged('r2');
      const v1 = mockClients[0].options.callbacks.validateInstance;
      const v2 = mockClients[1].options.callbacks.validateInstance;
      expect(v1('r1', 'i1')).toBe('ok');
      expect(v1('r1', 'i1')).toBe('ok');
      expect(v2('r2', 'i1')).toBe('conflict');
      expect(v1('r1', 'i2')).toBe('mismatch');
      expect(Reflect.get(service['logger'], 'error')).toHaveBeenCalledWith(
        'Palazzo instance i1 is already owned by r1; rejecting r2',
      );
      expect(Reflect.get(service['logger'], 'error')).toHaveBeenCalledWith(
        'Program r1 expected Palazzo instance i1 but found i2',
      );
    });
  });

  describe('isReconciled / getStatus / listStatuses', () => {
    it('is false without a client or a reported status', async () => {
      const { service, prisma } = build();
      expect(service.isReconciled('r1')).toBe(false);
      expect(service.getStatus('r1')).toBeNull();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      expect(service.isReconciled('r1')).toBe(false);
    });

    it('requires a connected/polling connection with a snapshot', async () => {
      const { service, prisma } = build();
      prisma.radioSettings.findFirst.mockResolvedValue({
        palazzoUrl: 'http://a',
        programState: { type: 'radio' },
      });
      await service.handleRadioSettingsChanged('r1');
      const onStatus = mockClients[0].options.callbacks.onStatus;
      onStatus('r1', { connection: 'connected', lastSnapshotAt: 't' });
      expect(service.isReconciled('r1')).toBe(true);
      onStatus('r1', { connection: 'polling', lastSnapshotAt: 't' });
      expect(service.isReconciled('r1')).toBe(true);
      onStatus('r1', { connection: 'connected', lastSnapshotAt: null });
      expect(service.isReconciled('r1')).toBe(false);
      onStatus('r1', { connection: 'error', lastSnapshotAt: 't' });
      expect(service.isReconciled('r1')).toBe(false);
      expect(service.getStatus('r1')).toBe(mockClients[0].status);
      expect(service.listStatuses()).toEqual([mockClients[0].status]);
    });
  });

  describe('aggregate metrics', () => {
    it('counts degraded and stale programs', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-10-02T10:00:00.000Z'));
      try {
        const { service, prisma, metrics } = build();
        prisma.radioSettings.findFirst.mockResolvedValue({
          palazzoUrl: 'http://a',
          programState: { type: 'radio' },
        });
        for (const id of ['a', 'b', 'c', 'd'])
          await service.handleRadioSettingsChanged(id);
        mockClients[0].status = { degraded: true, lastEventAt: null };
        mockClients[1].status = {
          degraded: false,
          lastEventAt: '2026-10-02T09:59:50.000Z',
        };
        mockClients[2].status = {
          degraded: true,
          lastEventAt: '2026-10-02T09:59:59.000Z',
        };
        mockClients[3].status = { degraded: false, lastEventAt: null };
        mockClients[0].options.callbacks.onStatus('a', mockClients[0].status);
        expect(metrics.recordDegradedPrograms).toHaveBeenLastCalledWith(2);
        expect(metrics.recordStaleTelemetryPrograms).toHaveBeenLastCalledWith(
          0,
        );
        jest.setSystemTime(new Date('2026-10-02T10:00:06.000Z'));
        mockClients[0].options.callbacks.onStatus('a', mockClients[0].status);
        expect(metrics.recordStaleTelemetryPrograms).toHaveBeenLastCalledWith(
          1,
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('counts a stream gone stale on a refresh, with no status change (the watchdog tick)', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-10-02T10:00:00.000Z'));
      try {
        const { service, prisma, metrics } = build();
        prisma.radioSettings.findFirst.mockResolvedValue({
          palazzoUrl: 'http://a',
          programState: { type: 'radio' },
        });
        await service.handleRadioSettingsChanged('a');
        const client = mockClients[0] as {
          status: unknown;
          options: {
            callbacks: { onStatus: (id: string, status: unknown) => void };
          };
        };
        client.status = {
          degraded: false,
          lastEventAt: '2026-10-02T10:00:00.000Z',
        };
        client.options.callbacks.onStatus('a', client.status);
        expect(metrics.recordStaleTelemetryPrograms).toHaveBeenLastCalledWith(
          0,
        );
        // Connected the whole time: no status change, only the clock moves.
        jest.setSystemTime(new Date('2026-10-02T10:00:20.000Z'));
        service.refreshAggregateMetrics();
        expect(metrics.recordStaleTelemetryPrograms).toHaveBeenLastCalledWith(
          1,
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
