import { Metadata, status } from '@grpc/grpc-js';
import {
  GrpcStreamControlClient,
  LIST_RECORDINGS_DEADLINE_MS,
  loadStreamControlService,
} from './grpc-stream-control.client';
import { CondellError } from './stream-control';

type Method = {
  path: string;
  requestStream: boolean;
  responseStream: boolean;
  requestSerialize: (value: unknown) => Buffer;
  responseDeserialize: (bytes: Buffer) => unknown;
  responseSerialize: (value: unknown) => Buffer;
};

/** The service definition the embedded proto loads to: the wire shapes croccante#68 pins. */
const definition = (
  loadStreamControlService() as unknown as { service: Record<string, Method> }
).service;

function fakeService(read: () => AsyncIterable<unknown>) {
  const calls: {
    method: string;
    request: unknown;
    metadata: Metadata;
    options?: { deadline: Date };
  }[] = [];
  const cancel = jest.fn();
  const answers: { error?: unknown; response?: unknown } = {};
  const Service = jest.fn(function (this: Record<string, unknown>) {
    this.ListRecordings = (
      request: unknown,
      metadata: Metadata,
      options: { deadline: Date },
      callback: (error: unknown, response?: unknown) => void,
    ) => {
      calls.push({ method: 'ListRecordings', request, metadata, options });
      callback(answers.error ?? null, answers.response);
    };
    this.ReadRecording = (request: unknown, metadata: Metadata) => {
      calls.push({ method: 'ReadRecording', request, metadata });
      return Object.assign(read(), { cancel });
    };
  }) as never;
  return { Service, calls, cancel, answers };
}

describe('GrpcStreamControlClient: recordings (croccante#68)', () => {
  it('declares ListRecordings unary and ReadRecording server-streaming under the StreamControl path', () => {
    expect(definition.ListRecordings).toMatchObject({
      path: '/condell.v1.StreamControl/ListRecordings',
      requestStream: false,
      responseStream: false,
    });
    expect(definition.ReadRecording).toMatchObject({
      path: '/condell.v1.StreamControl/ReadRecording',
      requestStream: false,
      responseStream: true,
    });
  });

  it('puts every field on the pinned field number', () => {
    // ListRecordingsRequest { stream_id = 1 }
    expect(
      definition.ListRecordings.requestSerialize({ stream_id: 'a' }).toString(
        'hex',
      ),
    ).toBe('0a0161');
    // ReadRecordingRequest { stream_id = 1; recording_id = 2; offset = 3 }
    expect(
      definition.ReadRecording.requestSerialize({
        stream_id: 'a',
        recording_id: 'b',
        offset: '5',
      }).toString('hex'),
    ).toBe('0a01611201621805');
    // Recording { id=1 state=2 started_at=3 ended_at=4 byte_length=5 duration_ms=6 sha256=7 label=8 }
    const recording = Buffer.from(
      '0a0169' +
        '120173' +
        '1a0162' +
        '220165' +
        '2807' +
        '3009' +
        '3a0168' +
        '42016c',
      'hex',
    );
    const list = Buffer.concat([
      Buffer.from([0x0a, recording.length]),
      recording,
    ]);
    expect(definition.ListRecordings.responseDeserialize(list)).toEqual({
      recordings: [
        {
          id: 'i',
          state: 's',
          started_at: 'b',
          ended_at: 'e',
          byte_length: '7',
          duration_ms: '9',
          sha256: 'h',
          label: 'l',
        },
      ],
    });
    // ReadRecordingChunk { data = 1; offset = 2 }
    expect(
      definition.ReadRecording.responseDeserialize(
        Buffer.from('0a02abcd1003', 'hex'),
      ),
    ).toEqual({ data: Buffer.from('abcd', 'hex'), offset: '3' });
  });

  it('lists a stream with the bearer token and a deadline', async () => {
    const { Service, calls, answers } = fakeService(() =>
      (async function* () {})(),
    );
    answers.response = { recordings: [{ id: 'p1', state: 'complete' }] };
    const client = new GrpcStreamControlClient('croccante.example:443', {
      secure: true,
      service: Service,
    });
    const before = Date.now();
    await expect(client.listRecordings('fifthbell', 'pat')).resolves.toEqual([
      { id: 'p1', state: 'complete' },
    ]);
    expect(calls[0].request).toEqual({ stream_id: 'fifthbell' });
    expect(calls[0].metadata.get('authorization')).toEqual(['Bearer pat']);
    const deadline = calls[0].options!.deadline.getTime();
    expect(deadline).toBeGreaterThanOrEqual(
      before + LIST_RECORDINGS_DEADLINE_MS,
    );
    expect(deadline).toBeLessThanOrEqual(
      Date.now() + LIST_RECORDINGS_DEADLINE_MS,
    );

    answers.response = {};
    await expect(client.listRecordings('fifthbell', 'pat')).resolves.toEqual(
      [],
    );
  });

  it('answers UNIMPLEMENTED as a CondellError a caller can act on', async () => {
    const { Service, answers } = fakeService(() => (async function* () {})());
    answers.error = Object.assign(new Error('no such method'), {
      code: status.UNIMPLEMENTED,
      metadata: new Metadata(),
      details: '',
    });
    const client = new GrpcStreamControlClient('croccante.example:443', {
      secure: true,
      service: Service,
    });
    await expect(client.listRecordings('fifthbell', 'pat')).rejects.toEqual(
      new CondellError('UNIMPLEMENTED', null),
    );
  });

  it('reads a part from an offset, chunk by chunk, and ends the call when done', async () => {
    const chunks = [
      { data: Buffer.from('ab'), offset: '5' },
      { data: Buffer.from('cd'), offset: '7' },
    ];
    const { Service, calls, cancel } = fakeService(() =>
      (async function* () {
        await Promise.resolve();
        yield* chunks;
      })(),
    );
    const client = new GrpcStreamControlClient('croccante.example:443', {
      secure: true,
      service: Service,
    });
    const read: unknown[] = [];
    for await (const chunk of client.readRecording('fifthbell', 'p1', 5, 'pat'))
      read.push(chunk);
    expect(read).toEqual(chunks);
    expect(calls[0].request).toEqual({
      stream_id: 'fifthbell',
      recording_id: 'p1',
      offset: '5',
    });
    expect(calls[0].metadata.get('authorization')).toEqual(['Bearer pat']);
    expect(cancel).toHaveBeenCalled();
  });

  it('cancels the call on the signal, and turns a refusal into a CondellError', async () => {
    const controller = new AbortController();
    const { Service, cancel } = fakeService(() =>
      (async function* () {
        await Promise.resolve();
        yield { data: Buffer.from('ab'), offset: '0' };
        throw Object.assign(new Error('gone'), {
          code: status.NOT_FOUND,
          metadata: new Metadata(),
          details: '',
        });
      })(),
    );
    const client = new GrpcStreamControlClient('croccante.example:443', {
      secure: true,
      service: Service,
    });
    const reader = client
      .readRecording('fifthbell', 'p1', 0, 'pat', controller.signal)
      [Symbol.asyncIterator]();
    await reader.next();
    expect(cancel).not.toHaveBeenCalled();
    controller.abort();
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(reader.next()).rejects.toEqual(
      new CondellError('NOT_FOUND', null),
    );
  });
});
