import { Metadata } from '@grpc/grpc-js';
import { CONDELL_CONTROL_PROTO } from './control-proto';
import { GrpcStreamControlClient } from './grpc-stream-control.client';
import { CondellError, type OrderWire } from './stream-control';

type Callback = (error: unknown, response?: unknown) => void;

/** A stand-in for the generated service constructor: each unary method answers through `answer`. */
function fakeService(
  answer: (
    method: string,
    request: unknown,
  ) => { error?: unknown; response?: unknown },
) {
  const calls: Array<{ method: string; request: unknown; metadata: Metadata }> =
    [];
  const make = (method: string) =>
    jest.fn((request: unknown, metadata: Metadata, callback: Callback) => {
      calls.push({ method, request, metadata });
      const { error, response } = answer(method, request);
      callback(error ?? null, response);
    });
  const Service = jest.fn(function (this: Record<string, unknown>) {
    this.Capabilities = make('Capabilities');
    this.Apply = make('Apply');
    this.Stop = make('Stop');
  }) as unknown as new (
    target: string,
    creds: unknown,
  ) => Record<
    'Stop' | 'Capabilities' | 'Apply',
    (...args: unknown[]) => unknown
  >;
  return { Service, calls };
}

const ORDER: OrderWire = {
  stream_id: 'modoitaliano.tv',
  role: 'DELIVER',
  generation: 42,
  lease_seconds: 90,
  deliver: { kind: 'TV', hls: true, icecast_aac: false },
};

function serviceError(code: number, reasonText?: string, details = '') {
  const metadata = new Metadata();
  if (reasonText)
    metadata.add('grpc-status-details-bin', Buffer.from(reasonText));
  return Object.assign(new Error('refused'), { code, metadata, details });
}

describe('GrpcStreamControlClient (alcantara#946-1, #946-3)', () => {
  it('embeds the proto as text so the build needs no asset file', () => {
    expect(CONDELL_CONTROL_PROTO).toContain('service StreamControl');
    expect(CONDELL_CONTROL_PROTO).toContain('package condell.v1;');
  });

  it('builds the channel with TLS for a secure endpoint and without it otherwise', () => {
    const secure = fakeService(() => ({}));
    new GrpcStreamControlClient('copacabana.example:443', {
      secure: true,
      service: secure.Service,
    });
    const insecure = fakeService(() => ({}));
    new GrpcStreamControlClient('localhost:50051', {
      secure: false,
      service: insecure.Service,
    });
    expect(secure.Service).toHaveBeenCalledWith(
      'copacabana.example:443',
      expect.anything(),
    );
    expect(insecure.Service).toHaveBeenCalledWith(
      'localhost:50051',
      expect.anything(),
    );
  });

  it('answers Capabilities with no credential', async () => {
    const answer = { contract: 'condell/v1', roles: ['DELIVER'] };
    const { Service, calls } = fakeService(() => ({ response: answer }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    await expect(client.capabilities()).resolves.toEqual(answer);
    expect(calls[0].metadata.get('authorization')).toEqual([]);
  });

  it('sends an Apply with the service token as the bearer metadata and the generation as a string', async () => {
    const status = {
      stream_id: 'modoitaliano.tv',
      generation: '42',
      state: 'ACCEPTED',
    };
    const { Service, calls } = fakeService(() => ({ response: status }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    await expect(client.apply(ORDER, 'fixture-service-token')).resolves.toEqual(
      status,
    );
    expect(calls[0].method).toBe('Apply');
    expect(calls[0].request).toEqual({ order: { ...ORDER, generation: '42' } });
    expect(calls[0].metadata.get('authorization')).toEqual([
      'Bearer fixture-service-token',
    ]);
  });

  it('sends a Stop with the stream id and generation, authorized the same way', async () => {
    const { Service, calls } = fakeService(() => ({ response: {} }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    await expect(
      client.stop('modoitaliano.tv', 42, 'fixture-service-token'),
    ).resolves.toBeUndefined();
    expect(calls[0].request).toEqual({
      stream_id: 'modoitaliano.tv',
      generation: 42,
    });
    expect(calls[0].metadata.get('authorization')).toEqual([
      'Bearer fixture-service-token',
    ]);
  });

  it('maps a FAILED_PRECONDITION stream-claimed refusal to a CondellError with its reason', async () => {
    const { Service } = fakeService(() => ({
      error: serviceError(9, 'stream-claimed'),
    }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    const error = await client
      .apply(ORDER, 't')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CondellError);
    expect(error).toMatchObject({
      code: 'FAILED_PRECONDITION',
      reason: 'stream-claimed',
    });
  });

  it('reads a reason from the status message when the details do not carry one', async () => {
    const { Service } = fakeService(() => ({
      error: serviceError(9, undefined, 'generation-conflict'),
    }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    await expect(client.apply(ORDER, 't')).rejects.toMatchObject({
      code: 'FAILED_PRECONDITION',
      reason: 'generation-conflict',
    });
  });

  it('reads a reason from a detail entry that is not a buffer', async () => {
    const error = serviceError(9);
    jest
      .spyOn(error.metadata, 'get')
      .mockReturnValue(['stale-generation' as never]);
    const { Service } = fakeService(() => ({ error }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    await expect(client.stop('s', 1, 't')).rejects.toMatchObject({
      reason: 'stale-generation',
    });
  });

  it('gives no reason for a status the contract does not name, and names an unknown code by number', async () => {
    const unavailable = fakeService(() => ({
      error: serviceError(14, undefined, 'the service is down'),
    }));
    const down = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: unavailable.Service,
    });
    await expect(down.capabilities()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      reason: null,
    });

    const unknown = fakeService(() => ({ error: serviceError(999) }));
    const odd = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: unknown.Service,
    });
    await expect(odd.apply(ORDER, 't')).rejects.toMatchObject({
      code: 'CODE_999',
      reason: null,
    });
  });

  it('keeps the token out of a refusal message', async () => {
    const { Service } = fakeService(() => ({
      error: serviceError(16, 'authorizer-unavailable'),
    }));
    const client = new GrpcStreamControlClient('x:1', {
      secure: false,
      service: Service,
    });
    const error = (await client
      .apply(ORDER, 'fixture-service-token')
      .catch((caught: unknown) => caught)) as CondellError;
    expect(error.message).not.toContain('fixture-service-token');
    expect(error.reason).toBe('authorizer-unavailable');
  });
});
