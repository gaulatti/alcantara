import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import type { CallRecordingService } from '../../call-recording/call-recording.service';
import type { McpContext } from '../contract';
import { CallRecordingMcpTools } from './call-recording';

// gaulatti/alcantara#897: call recording over MCP.

const ctx = {
  principal: { subject: 'agent', principalId: 'prn_fictional' },
} as unknown as McpContext;
const args = { program_id: 'main' } as never;

function setup(active: boolean | null) {
  const status = {
    programId: 'main',
    recording:
      active === null
        ? null
        : { active, startedAt: '2027-01-02T03:04:05.000Z', files: [] },
  };
  const recordings = {
    status: jest.fn().mockResolvedValue(status),
    start: jest.fn().mockResolvedValue(status),
    stop: jest.fn().mockResolvedValue(status),
  };
  const specs = new CallRecordingMcpTools(
    recordings as unknown as CallRecordingService,
  ).specs();
  const tool = (name: string) => specs.find((spec) => spec.name === name)!;
  return { recordings, specs, tool, status };
}

describe('call recording capabilities', () => {
  it('reads with webrtc:read and starts and stops with webrtc:operate as actions', () => {
    expect(
      setup(null).specs.map((s) => [s.name, s.permission, s.tier]),
    ).toEqual([
      ['webrtc_call_recording_status', ALCANTARA_PERMISSIONS.webrtc.read, 'R'],
      [
        'webrtc_call_recording_start',
        ALCANTARA_PERMISSIONS.webrtc.operate,
        'A',
      ],
      ['webrtc_call_recording_stop', ALCANTARA_PERMISSIONS.webrtc.operate, 'A'],
    ]);
  });

  it('answers the status as the service reads it', async () => {
    const { tool, status, recordings } = setup(true);
    const outcome = await tool('webrtc_call_recording_status').run(args, ctx);
    expect(recordings.status).toHaveBeenCalledWith('main');
    expect(outcome.result).toEqual(status);
  });

  it.each([
    ['start', null, 'not recording', true],
    ['stop', true, 'recording since 2027-01-02T03:04:05.000Z', false],
  ] as const)(
    'plans %s against the recording as it is, confirms it, and runs as the caller',
    async (action, active, said, recoverable) => {
      const { tool, recordings } = setup(active);
      const spec = tool(`webrtc_call_recording_${action}`);
      const plan = await spec.dryRun!(args, ctx);
      expect(plan.summary).toContain(`of main, now ${said}.`);
      expect(plan).toMatchObject({ recoverable, onAir: true });
      expect(recordings[action]).not.toHaveBeenCalled();
      await expect(spec.confirmTarget!(args, ctx)).resolves.toEqual({
        id: 'main',
        name: `main (${said})`,
      });
      const outcome = await spec.run(args, ctx);
      expect(recordings[action]).toHaveBeenCalledWith('main', 'agent');
      expect(outcome.audit).toEqual({ target: 'main' });
    },
  );
});

describe('call recording capability decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('falls back to Object when the service class is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('../../call-recording/call-recording.service', () => ({
        CallRecordingService: undefined,
      }));
      const provider =
        jest.requireActual<typeof import('./call-recording')>(
          './call-recording',
        ).CallRecordingMcpTools;
      expect(Reflect.getMetadata('design:paramtypes', provider)).toEqual([
        Object,
      ]);
    });
  });
});
