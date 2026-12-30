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
      // No field 2 on the wire (a Croccante from before whole recordings): none.
      whole_recordings: [],
    });
    // ReadRecordingChunk { data = 1; offset = 2 }
    expect(
      definition.ReadRecording.responseDeserialize(
        Buffer.from('0a02abcd1003', 'hex'),
      ),
    ).toEqual({ data: Buffer.from('abcd', 'hex'), offset: '3' });
  });

  it('reads the whole recordings from field 2, and none from an answer without it', () => {
    // WholeRecording { id=1 state=2 started_at=3 ended_at=4 byte_length=5 duration_ms=6 parts=7
    //   discontinuities=8 part_ids=9 }, as croccante's docs/recording-contract.md pins it.
    const whole = Buffer.from(
      '0a016c' + // id "l"
        '120163' + // state "c"
        '1a0161' + // started_at "a"
        '220162' + // ended_at "b"
        '2803' + // byte_length 3
        '3004' + // duration_ms 4
        '3802' + // parts 2
        '4001' + // discontinuities 1
        '4a0170' + // part_ids "p"
        '4a0171', // part_ids "q"
      'hex',
    );
    const part = Buffer.from('0a0169120173', 'hex');
    const parts = Buffer.concat([Buffer.from([0x0a, part.length]), part]);
    const both = Buffer.concat([
      parts,
      Buffer.from([0x12, whole.length]),
      whole,
    ]);
    const decoded = definition.ListRecordings.responseDeserialize(both) as {
      recordings: unknown[];
      whole_recordings: unknown[];
    };
    expect(decoded.recordings).toHaveLength(1);
    expect(decoded.whole_recordings).toEqual([
      {
        id: 'l',
        state: 'c',
        started_at: 'a',
        ended_at: 'b',
        byte_length: '3',
        duration_ms: '4',
        parts: '2',
        discontinuities: '1',
        part_ids: ['p', 'q'],
      },
    ]);
    // The same bytes without field 2 are what today's Croccante sends: the parts are read as before.
    expect(definition.ListRecordings.responseDeserialize(parts)).toEqual({
      recordings: decoded.recordings,
      whole_recordings: [],
    });
    // A size past 32 bits arrives whole, as a decimal string.
    const large = Buffer.from('0a016c' + '288080808020', 'hex');
    expect(
      definition.ListRecordings.responseDeserialize(
        Buffer.concat([Buffer.from([0x12, large.length]), large]),
      ),
    ).toMatchObject({
      whole_recordings: [{ id: 'l', byte_length: '8589934592' }],
    });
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
    await expect(client.listRecordings('fifthbell', 'pat')).resolves.toEqual({
      recordings: [{ id: 'p1', state: 'complete' }],
      whole_recordings: [],
    });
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
    await expect(client.listRecordings('fifthbell', 'pat')).resolves.toEqual({
      recordings: [],
      whole_recordings: [],
    });

    answers.response = {
      recordings: [{ id: 'p1', state: 'complete' }],
      whole_recordings: [{ id: 'rec-1', state: 'complete', parts: '1' }],
    };
    await expect(client.listRecordings('fifthbell', 'pat')).resolves.toEqual(
      answers.response,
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
