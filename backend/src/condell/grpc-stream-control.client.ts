import {
  Metadata,
  credentials,
  loadPackageDefinition,
  status,
  type ChannelCredentials,
  type ServiceError,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONDELL_CONTROL_PROTO } from './control-proto';
import {
  CONDELL_REASONS,
  CondellError,
  type CapabilitiesWire,
  type OrderWire,
  type ReadRecordingChunkWire,
  type RecordingListWire,
  type StreamControlClient,
  type StreamStatusWire,
} from './stream-control';

type UnaryMethod = (
  request: unknown,
  metadata: Metadata,
  callback: (error: ServiceError | null, response?: unknown) => void,
) => void;

type UnaryName = 'Capabilities' | 'Apply' | 'Stop';

/** A unary call with a deadline, so a read made on every status poll cannot hang. */
type DeadlineUnaryMethod = (
  request: unknown,
  metadata: Metadata,
  options: { deadline: Date },
  callback: (error: ServiceError | null, response?: unknown) => void,
) => void;

export const LIST_RECORDINGS_DEADLINE_MS = 10_000;

/** A server-streaming call: an object stream of messages that can be cancelled. */
type ServerStream = AsyncIterable<unknown> & { cancel(): void };

type StreamControlStub = Record<UnaryName, UnaryMethod> & {
  ListRecordings: DeadlineUnaryMethod;
  ReadRecording(request: unknown, metadata: Metadata): ServerStream;
};

type StreamControlConstructor = new (
  target: string,
  credentials: ChannelCredentials,
) => StreamControlStub;

/**
 * Loads the embedded proto once per process; a test passes its own proto text. The text is staged in a private
 * temporary directory only for the duration of the parse, because proto-loader reads files.
 */
export function loadStreamControlService(
  protoText: string = CONDELL_CONTROL_PROTO,
): StreamControlConstructor {
  const dir = mkdtempSync(join(tmpdir(), 'condell-proto-'));
  let definition: ReturnType<typeof loadSync>;
  try {
    const file = join(dir, 'control.proto');
    writeFileSync(file, protoText, { mode: 0o600 });
    definition = loadSync(file, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const pkg = loadPackageDefinition(definition) as unknown as {
    condell: { v1: { StreamControl: StreamControlConstructor } };
  };
  return pkg.condell.v1.StreamControl;
}

/**
 * alcantara#946-1, #946-3: a gRPC StreamControl client for one condell endpoint. The PAT travels only as the
 * `authorization` metadata of a call, and no request or refusal text is logged here. A refusal becomes a
 * CondellError whose reason is one of the contract's reasons, read from the status details.
 */
export class GrpcStreamControlClient implements StreamControlClient {
  private readonly client: StreamControlStub;

  constructor(
    target: string,
    options: { secure: boolean; service?: StreamControlConstructor },
  ) {
    const Service = options.service ?? loadStreamControlService();
    this.client = new Service(
      target,
      options.secure ? credentials.createSsl() : credentials.createInsecure(),
    );
  }

  capabilities(): Promise<CapabilitiesWire> {
    return this.call(
      'Capabilities',
      {},
      new Metadata(),
    ) as Promise<CapabilitiesWire>;
  }

  async apply(order: OrderWire, token: string): Promise<StreamStatusWire> {
    return (await this.call(
      'Apply',
      { order: wireOrder(order) },
      bearer(token),
    )) as StreamStatusWire;
  }

  async stop(
    streamId: string,
    generation: number,
    token: string,
  ): Promise<void> {
    await this.call('Stop', { stream_id: streamId, generation }, bearer(token));
  }

  async listRecordings(
    streamId: string,
    token: string,
  ): Promise<RecordingListWire> {
    const response = await new Promise<Partial<RecordingListWire> | undefined>(
      (resolve, reject) => {
        this.client.ListRecordings(
          { stream_id: streamId },
          bearer(token),
          { deadline: new Date(Date.now() + LIST_RECORDINGS_DEADLINE_MS) },
          (error, answer) => {
            if (error) reject(toCondellError(error));
            else resolve(answer as Partial<RecordingListWire>);
          },
        );
      },
    );
    return {
      recordings: Array.isArray(response?.recordings)
        ? response.recordings
        : [],
      // A service from before whole recordings sends no field 2: none.
      whole_recordings: Array.isArray(response?.whole_recordings)
        ? response.whole_recordings
        : [],
    };
  }

  async *readRecording(
    streamId: string,
    recordingId: string,
    offset: number,
    token: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ReadRecordingChunkWire> {
    const call = this.client.ReadRecording(
      {
        stream_id: streamId,
        recording_id: recordingId,
        offset: String(offset),
      },
      bearer(token),
    );
    const cancel = () => call.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      // The call is read one message at a time, so a slow reader holds back the service, not this process.
      for await (const chunk of call) yield chunk as ReadRecordingChunkWire;
    } catch (error) {
      throw toCondellError(error as ServiceError);
    } finally {
      signal?.removeEventListener('abort', cancel);
      call.cancel();
    }
  }

  private call(
    method: UnaryName,
    request: unknown,
    metadata: Metadata,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.client[method](request, metadata, (error, response) => {
        if (error) reject(toCondellError(error));
        else resolve(response);
      });
    });
  }
}

function bearer(token: string): Metadata {
  const metadata = new Metadata();
  metadata.set('authorization', `Bearer ${token}`);
  return metadata;
}

/** The proto takes the generation as an int64; the wire form is its decimal string. */
function wireOrder(order: OrderWire): unknown {
  return { ...order, generation: String(order.generation) };
}

function toCondellError(error: ServiceError): CondellError {
  const code = status[error.code] ?? `CODE_${error.code}`;
  return new CondellError(code, reasonOf(error));
}

/** The first contract reason found in the status details; the details carry google.rpc.ErrorInfo. */
function reasonOf(error: ServiceError): string | null {
  const details = error.metadata?.get('grpc-status-details-bin') ?? [];
  const text = [
    ...details.map((entry) =>
      Buffer.isBuffer(entry) ? entry.toString('utf8') : String(entry),
    ),
    typeof error.details === 'string' ? error.details : '',
  ].join('\n');
  return CONDELL_REASONS.find((reason) => text.includes(reason)) ?? null;
}
