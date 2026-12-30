import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import {
  RecorderRejectedError,
  RecorderUnavailableError,
  type CondellRecorder,
} from '../condell/condell-recorder';
import type { AlanaRecordingClient } from './alana-recording.client';
import { RecordingService } from './recording.service';

const TARGET = {
  endpoint: 'https://croccante.example',
  streamId: 'fifthbell',
  wanted: null,
};

function build(target: typeof TARGET | null | Error = TARGET) {
  const alana = {
    status: jest.fn().mockResolvedValue({ state: 'idle', from: 'alana' }),
    command: jest.fn().mockResolvedValue({ state: 'requested', from: 'alana' }),
    openRecordingFile: jest.fn().mockResolvedValue({ status: 200 }),
    tapeStatus: jest.fn().mockResolvedValue({ tape: true }),
    tapeCommand: jest.fn().mockResolvedValue({ tape: true }),
  };
  const condell = {
    target: jest.fn(() =>
      target instanceof Error
        ? Promise.reject(target)
        : Promise.resolve(target),
    ),
    status: jest
      .fn()
      .mockResolvedValue({ state: 'idle', recorder: 'croccante' }),
    start: jest.fn().mockResolvedValue({ state: 'requested' }),
    stop: jest.fn().mockResolvedValue({ state: 'finalizing' }),
    open: jest.fn().mockResolvedValue({ status: 206 }),
  };
  const metrics = { recordRecordingCommand: jest.fn() };
  const service = new RecordingService(
    alana as unknown as AlanaRecordingClient,
    condell as unknown as CondellRecorder,
    metrics as never,
  );
  return { alana, condell, metrics, service };
}

describe('RecordingService (croccante#68)', () => {
  it('keeps a program that is not on a Condell chain on Alana, call for call', async () => {
    const { alana, condell, service } = build(null);
    await expect(service.status('main')).resolves.toMatchObject({
      from: 'alana',
    });
    await service.command('main', 'start', 'key-1');
    await service.command('main', 'stop', 'key-2');
    await service.openFile('main', undefined, 'bytes=0-');
    expect(alana.status).toHaveBeenCalledWith('main');
    expect(alana.command).toHaveBeenNthCalledWith(1, 'main', 'start', 'key-1');
    expect(alana.command).toHaveBeenNthCalledWith(2, 'main', 'stop', 'key-2');
    expect(alana.openRecordingFile).toHaveBeenCalledWith('main', 'bytes=0-');
    expect(condell.status).not.toHaveBeenCalled();
    expect(condell.start).not.toHaveBeenCalled();
    expect(condell.open).not.toHaveBeenCalled();
  });

  it('stays on Alana when the chain lookup fails, and with no Condell recorder wired', async () => {
    const failing = build(new Error('database down'));
    await expect(failing.service.status('main')).resolves.toMatchObject({
      from: 'alana',
    });
    const alana = {
      status: jest.fn(() => 'now'),
      command: jest.fn(() => 'now'),
    };
    const bare = new RecordingService(alana as never);
    expect(bare.status('main')).toBe('now');
    expect(bare.command('main', 'start', 'k')).toBe('now');
  });

  it('sends a program on a Condell chain to Croccante and never to Alana', async () => {
    const { alana, condell, metrics, service } = build();
    await expect(service.status('fifthbell')).resolves.toMatchObject({
      recorder: 'croccante',
    });
    await service.command('fifthbell', 'start', 'key-1');
    await service.command('fifthbell', 'stop', 'key-2');
    await expect(
      service.openFile('fifthbell', 'p1', 'bytes=5-'),
    ).resolves.toEqual({ status: 206 });
    expect(condell.status).toHaveBeenCalledWith('fifthbell', TARGET);
    expect(condell.start).toHaveBeenCalledWith('fifthbell', TARGET);
    expect(condell.stop).toHaveBeenCalledWith('fifthbell', TARGET);
    expect(condell.open).toHaveBeenCalledWith(TARGET, 'p1', 'bytes=5-');
    expect(alana.status).not.toHaveBeenCalled();
    expect(alana.command).not.toHaveBeenCalled();
    expect(alana.openRecordingFile).not.toHaveBeenCalled();
    expect(metrics.recordRecordingCommand.mock.calls).toEqual([
      ['start', 'accepted'],
      ['stop', 'accepted'],
    ]);
  });

  it('answers an unusable recorder as 503 with the closed reason and one plain sentence', async () => {
    const { condell, metrics, service } = build();
    const error = new RecorderUnavailableError('recorder-not-implemented');
    condell.status.mockRejectedValue(error);
    condell.start.mockRejectedValue(error);
    condell.open.mockRejectedValue(error);
    for (const call of [
      () => service.status('fifthbell'),
      () => service.command('fifthbell', 'start', 'key'),
      () => service.openFile('fifthbell', undefined, undefined),
    ]) {
      const refusal = await call().catch((caught: unknown) => caught);
      expect(refusal).toBeInstanceOf(ServiceUnavailableException);
      expect((refusal as ServiceUnavailableException).getResponse()).toEqual({
        error: 'RECORDING_UNAVAILABLE',
        reason: 'recorder-not-implemented',
        message: 'Croccante does not have a recorder yet.',
      });
    }
    expect(metrics.recordRecordingCommand).toHaveBeenCalledWith(
      'start',
      'recorder-not-implemented',
    );
  });

  it('passes the whole recordings of a status on, and opens one by its id like a part', async () => {
    const { alana, condell, service } = build();
    const wholeRecordings = [
      {
        id: 'rec-1',
        state: 'complete',
        startedAt: '2026-12-27T15:30:20Z',
        endedAt: '2026-12-27T17:40:20Z',
        bytes: 3000,
        durationSeconds: 7800,
        parts: 3,
        discontinuities: 0,
        partIds: ['p0', 'p1', 'p2'],
        downloadable: true,
      },
    ];
    condell.status.mockResolvedValue({
      state: 'complete',
      recorder: 'croccante',
      recordings: [],
      wholeRecordings,
    });
    await expect(service.status('fifthbell')).resolves.toMatchObject({
      wholeRecordings,
    });
    await service.openFile('fifthbell', 'rec-1', 'bytes=100-');
    expect(condell.open).toHaveBeenCalledWith(TARGET, 'rec-1', 'bytes=100-');
    expect(alana.openRecordingFile).not.toHaveBeenCalled();

    condell.open.mockRejectedValue(
      new RecorderUnavailableError('recorder-busy'),
    );
    const refusal = await service
      .openFile('fifthbell', 'rec-1', undefined)
      .catch((caught: unknown) => caught);
    expect((refusal as ServiceUnavailableException).getResponse()).toEqual({
      error: 'RECORDING_UNAVAILABLE',
      reason: 'recorder-busy',
      message:
        'Croccante is sending other recordings right now. Try again in a moment.',
    });
  });

  it('answers a start or stop that does not apply as 409 with its reason', async () => {
    const { condell, service } = build();
    condell.stop.mockRejectedValue(new RecorderRejectedError('not-active'));
    const refusal = await service
      .command('fifthbell', 'stop', 'key')
      .catch((caught: unknown) => caught);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as ConflictException).getResponse()).toEqual({
      error: 'RECORDING_COMMAND_REJECTED',
      reason: 'not-active',
    });
    condell.start.mockRejectedValue(new Error('unexpected'));
    await expect(service.command('fifthbell', 'start', 'key')).rejects.toThrow(
      'unexpected',
    );
  });

  it('leaves the tape to Alana', async () => {
    const { alana, service } = build();
    await service.tapeStatus('fifthbell');
    await service.tapeCommand('fifthbell', 'start', 'key');
    expect(alana.tapeStatus).toHaveBeenCalledWith('fifthbell');
    expect(alana.tapeCommand).toHaveBeenCalledWith('fifthbell', 'start', 'key');
  });
});
