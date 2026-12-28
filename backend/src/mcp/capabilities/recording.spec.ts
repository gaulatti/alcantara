import { ServiceUnavailableException } from '@nestjs/common';
import type { RecordingService } from '../../recording/recording.service';
import { McpToolError, type McpContext } from '../contract';
import { RecordingMcpTools } from './recording';

// croccante#68: the recording capabilities for a program recorded by Croccante.

const ctx = {
  principal: { subject: 'agent', principalId: 'prn_fictional' },
} as unknown as McpContext;

function setup() {
  const recording = {
    status: jest.fn(),
    command: jest.fn(),
    tapeStatus: jest.fn(),
    tapeCommand: jest.fn(),
  };
  const specs = new RecordingMcpTools(
    recording as unknown as RecordingService,
  ).specs();
  const tool = (name: string) => specs.find((spec) => spec.name === name)!;
  return { recording, tool };
}

const CROCCANTE_STATUS = {
  recorder: 'croccante',
  enabled: true,
  state: 'active',
  recordingId: 'rec-20261227T153012Z-a1b2c3',
  recordings: [
    {
      id: 'p1',
      recordingId: 'rec-20261227T153012Z-a1b2c3',
      state: 'recording',
      startedAt: '2026-12-27T15:30:20Z',
      endedAt: null,
      bytes: 1000,
      durationSeconds: 12,
      sha256: null,
      downloadable: false,
    },
  ],
};

describe('recording capabilities over Croccante (croccante#68)', () => {
  it('answers the status with the wanted recording and the recorded parts, and no link or credential', async () => {
    const { recording, tool } = setup();
    recording.status.mockResolvedValue(CROCCANTE_STATUS);
    const outcome = await tool('recording_status').run(
      { program_id: 'fifthbell' } as never,
      ctx,
    );
    expect(recording.status).toHaveBeenCalledWith('fifthbell');
    expect(outcome.result).toEqual(CROCCANTE_STATUS);
    expect(JSON.stringify(outcome.result)).not.toMatch(/https?:|ticket|token/i);
  });

  it('says why the recorder is unavailable, in the sentence the service gives', async () => {
    const { recording, tool } = setup();
    const refusal = new ServiceUnavailableException({
      error: 'RECORDING_UNAVAILABLE',
      reason: 'recorder-not-implemented',
      message: 'Croccante does not have a recorder yet.',
    });
    recording.status.mockRejectedValue(refusal);
    recording.command.mockRejectedValue(refusal);
    const expected = new McpToolError(
      'unavailable',
      'Croccante does not have a recorder yet.',
    );
    await expect(
      tool('recording_status').run({ program_id: 'fifthbell' } as never, ctx),
    ).rejects.toEqual(expected);
    await expect(
      tool('recording_start').dryRun!(
        { program_id: 'fifthbell', command_key: 'k' } as never,
        ctx,
      ),
    ).rejects.toEqual(expected);
  });

  it('can still plan and confirm a stop while the recorder cannot be read', async () => {
    const { recording, tool } = setup();
    recording.status.mockRejectedValue(
      new ServiceUnavailableException({
        error: 'RECORDING_UNAVAILABLE',
        reason: 'recorder-not-reported',
        message:
          'Croccante took the order but did not report a recording for it.',
      }),
    );
    const args = { program_id: 'fifthbell', command_key: 'k' } as never;
    const plan = await tool('recording_stop').dryRun!(args, ctx);
    expect(plan.summary).toContain('Now: unavailable.');
    await expect(
      tool('recording_stop').confirmTarget!(args, ctx),
    ).resolves.toMatchObject({ id: 'fifthbell' });
  });

  it("leaves Alana's own refusals as they were", async () => {
    const { recording, tool } = setup();
    const refusal = new ServiceUnavailableException({
      error: 'ALANA_RECORDING_UNAVAILABLE',
    });
    recording.status.mockRejectedValue(refusal);
    await expect(
      tool('recording_status').run({ program_id: 'main' } as never, ctx),
    ).rejects.toBe(refusal);
  });

  it('describes where a Condell program is recorded', () => {
    const { tool } = setup();
    expect(tool('recording_status').description).toContain('Croccante');
    expect(tool('recording_start').description).toContain(
      'does not touch what is on air',
    );
  });
});
