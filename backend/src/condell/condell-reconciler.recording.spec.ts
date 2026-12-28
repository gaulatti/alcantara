import { CapabilityDetector } from './capability-detector';
import { CondellReconciler, renewalIntervalMs } from './condell-reconciler';
import {
  FIXTURE_SERVICE_TOKEN,
  FakeCondell,
  TV_ENDPOINTS,
  fakeClock,
  fakeLog,
  fullTvCapabilities,
  fullTvProgram,
} from './condell.testing';
import type { ProgramChain } from './order-plan';
import { CondellError, RECORDING_LABEL } from './stream-control';

const PUBLISH = {
  provider: 'aws-secretsmanager' as const,
  secret_id: 'alcantara/condell/publish-pat',
  field: 'token',
};

function build() {
  const clock = fakeClock();
  const fake = new FakeCondell(fullTvCapabilities());
  fake.recorders.add(TV_ENDPOINTS.croccante);
  const log = fakeLog();
  const state: { programs: ProgramChain[] } = { programs: [fullTvProgram()] };
  const ended: string[] = [];
  const detector = new CapabilityDetector(fake.probe, clock.now);
  const make = () =>
    new CondellReconciler({
      source: { list: () => Promise.resolve(state.programs) },
      endpoint: fake.endpoint,
      detector,
      tokens: { token: () => Promise.resolve(FIXTURE_SERVICE_TOKEN) },
      publishRef: PUBLISH,
      now: clock.now,
      log,
      recordingEnded: (programId) => {
        ended.push(programId);
        return Promise.resolve();
      },
    });
  const want = (recordingId: string | null) => {
    state.programs = [{ ...state.programs[0], recordingId }];
  };
  return { clock, fake, log, state, ended, want, make, reconciler: make() };
}

const sent = (fake: FakeCondell, from = 0) =>
  fake.applied.slice(from).map((entry) => ({
    role: entry.order.role,
    generation: entry.order.generation,
    recording: entry.order.labels?.[RECORDING_LABEL] ?? null,
  }));

describe('CondellReconciler: the recording label (croccante#68)', () => {
  it('sends a new label to Distribute alone, with a higher generation, and nothing to render or deliver', async () => {
    const { clock, fake, want, reconciler } = build();
    await reconciler.runDue();
    const start = clock.t;
    expect(sent(fake)).toEqual([
      { role: 'DELIVER', generation: start, recording: null },
      { role: 'DISTRIBUTE', generation: start, recording: null },
      { role: 'RENDER', generation: start, recording: null },
    ]);
    expect(reconciler.appliedRecording('modoitaliano.tv')).toBeNull();

    clock.advance(1_000);
    want('rec-1');
    await reconciler.runDue();
    expect(sent(fake, 3)).toEqual([
      { role: 'DISTRIBUTE', generation: clock.t, recording: 'rec-1' },
    ]);
    expect(fake.stopped).toEqual([]);
    expect(reconciler.appliedRecording('modoitaliano.tv')).toBe('rec-1');
    // The order is otherwise the one already held: same outputs, same lease.
    expect(fake.applied[3].order.outputs).toEqual(
      fake.applied[1].order.outputs,
    );
    expect(fake.applied[3].order.lease_seconds).toBe(
      fake.applied[1].order.lease_seconds,
    );
    // The reported chain shows the recording output on Distribute only.
    const chain = reconciler.chainState('modoitaliano.tv')!;
    expect(chain.find((role) => role.role === 'DISTRIBUTE')?.outputs).toEqual([
      { id: 'recording', state: 'ACCEPTED', lastError: null },
    ]);

    // A pass with nothing new sends nothing.
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(4);
  });

  it('keeps the label, and each role its own generation, through renewals', async () => {
    const { clock, fake, want, reconciler } = build();
    await reconciler.runDue();
    const start = clock.t;
    clock.advance(1_000);
    want('rec-1');
    await reconciler.runDue();
    const labelled = clock.t;

    clock.advance(renewalIntervalMs(90));
    await reconciler.runDue();
    expect(sent(fake, 4)).toEqual([
      { role: 'DELIVER', generation: start, recording: null },
      { role: 'DISTRIBUTE', generation: labelled, recording: 'rec-1' },
      { role: 'RENDER', generation: start, recording: null },
    ]);
  });

  it('removes the label from Distribute alone, and stops each role at its own generation', async () => {
    const { clock, fake, state, want, reconciler } = build();
    await reconciler.runDue();
    const start = clock.t;
    clock.advance(1_000);
    want('rec-1');
    await reconciler.runDue();
    clock.advance(1_000);
    want(null);
    await reconciler.runDue();
    expect(sent(fake, 4)).toEqual([
      { role: 'DISTRIBUTE', generation: clock.t, recording: null },
    ]);
    expect(reconciler.appliedRecording('modoitaliano.tv')).toBeNull();

    state.programs = [];
    await reconciler.runDue();
    expect(
      fake.stopped.map((stop) => [stop.endpoint, stop.generation]),
    ).toEqual([
      [TV_ENDPOINTS.alana, start],
      [TV_ENDPOINTS.croccante, clock.t],
      [TV_ENDPOINTS.copacabana, start],
    ]);
  });

  it('carries the label beside the slate labels, and a slate change still re-sends every role', async () => {
    const { clock, fake, state, reconciler } = build();
    state.programs = [
      { ...fullTvProgram(), slateLabels: { 'slate.title': 'Back soon' } },
    ];
    await reconciler.runDue();
    clock.advance(1_000);
    state.programs = [{ ...state.programs[0], recordingId: 'rec-1' }];
    await reconciler.runDue();
    expect(fake.applied[3].order.labels).toEqual({
      'slate.title': 'Back soon',
      [RECORDING_LABEL]: 'rec-1',
    });

    clock.advance(1_000);
    state.programs = [
      { ...state.programs[0], slateLabels: { 'slate.title': 'Soon' } },
    ];
    await reconciler.runDue();
    // A chain change raises every role above the label's generation, and the label stays on.
    expect(sent(fake, 4)).toEqual([
      { role: 'DELIVER', generation: clock.t, recording: null },
      { role: 'DISTRIBUTE', generation: clock.t, recording: 'rec-1' },
      { role: 'RENDER', generation: clock.t, recording: null },
    ]);
  });

  it('re-sends the same label once after a restart: the recording is neither dropped nor doubled', async () => {
    const { clock, fake, want, make, reconciler } = build();
    await reconciler.runDue();
    clock.advance(1_000);
    want('rec-1');
    await reconciler.runDue();

    clock.advance(5_000);
    const restarted = make();
    await restarted.runDue();
    await restarted.runDue();
    expect(sent(fake, 4)).toEqual([
      { role: 'DELIVER', generation: clock.t, recording: null },
      { role: 'DISTRIBUTE', generation: clock.t, recording: 'rec-1' },
      { role: 'RENDER', generation: clock.t, recording: null },
    ]);
    expect(restarted.appliedRecording('modoitaliano.tv')).toBe('rec-1');
  });

  it('sends a label that was not accepted again on the next pass, still to Distribute alone', async () => {
    const { clock, fake, log, want, reconciler } = build();
    await reconciler.runDue();
    const renewAt = clock.t + renewalIntervalMs(90);
    clock.advance(1_000);
    want('rec-1');
    fake.refusals.set(
      TV_ENDPOINTS.croccante,
      new CondellError('UNAVAILABLE', null),
    );
    await reconciler.runDue();
    expect(fake.applied).toHaveLength(3);
    expect(reconciler.appliedRecording('modoitaliano.tv')).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);

    fake.refusals.clear();
    clock.advance(1_000);
    await reconciler.runDue();
    expect(sent(fake, 3)).toEqual([
      { role: 'DISTRIBUTE', generation: clock.t - 1_000, recording: 'rec-1' },
    ]);

    // The failed label did not move the renewal: the other roles renew when they were due.
    clock.t = renewAt;
    await reconciler.runDue();
    expect(sent(fake, 4).map((order) => order.role)).toEqual([
      'DELIVER',
      'DISTRIBUTE',
      'RENDER',
    ]);
  });

  it('does not chase a label when Distribute is not sent over condell', async () => {
    const { fake, state, reconciler } = build();
    state.programs = [
      {
        ...fullTvProgram('p', { distributeUrl: null, externalTargets: [] }),
        recordingId: 'rec-1',
      },
    ];
    await reconciler.runDue();
    await reconciler.runDue();
    expect(fake.applied.map((entry) => entry.order.role)).toEqual([
      'DELIVER',
      'RENDER',
    ]);
    expect(reconciler.appliedRecording('p')).toBeUndefined();
  });

  it('tells its owner when a program leaves the air, and runs passes one after another', async () => {
    const { fake, state, ended, reconciler } = build();
    await Promise.all([reconciler.runDue(), reconciler.runDue()]);
    expect(fake.applied).toHaveLength(3);
    state.programs = [];
    await reconciler.runDue();
    expect(ended).toEqual(['modoitaliano.tv']);
    expect(reconciler.appliedRecording('modoitaliano.tv')).toBeUndefined();
  });

  it('never logs the label value or the token', async () => {
    const { clock, log, want, reconciler } = build();
    await reconciler.runDue();
    clock.advance(1_000);
    want('rec-secret-name');
    await reconciler.runDue();
    const lines = JSON.stringify([
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(lines).not.toContain(FIXTURE_SERVICE_TOKEN);
    expect(lines).not.toContain('rec-secret-name');
  });
});
