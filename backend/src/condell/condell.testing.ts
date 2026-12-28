import type { ProgramChain } from './order-plan';
import {
  CondellError,
  type CapabilitiesWire,
  type OrderWire,
  type StreamControlClient,
  type StreamStatusWire,
} from './stream-control';

/**
 * Test doubles of the condell port: an in-memory set of endpoints that answer Capabilities, record every Apply and
 * Stop with the credential they were sent with, and refuse on demand. No network, no clock of its own.
 */

export const FIXTURE_SERVICE_TOKEN = 'fixture-service-token';

export interface AppliedOrder {
  endpoint: string;
  order: OrderWire;
  token: string;
}

export interface StoppedOrder {
  endpoint: string;
  streamId: string;
  generation: number;
  token: string;
}

export class FakeCondell {
  readonly applied: AppliedOrder[] = [];
  readonly stopped: StoppedOrder[] = [];
  readonly probes: string[] = [];
  /** An error an endpoint refuses every Apply or Stop with. */
  readonly refusals = new Map<string, CondellError>();
  /** Extra status fields an endpoint answers an order with (state, input, outputs). */
  readonly answers = new Map<string, Partial<StreamStatusWire>>();
  readonly stopRefusals = new Map<string, CondellError>();

  constructor(
    /** A service's capabilities, or 'down' when it does not answer (a legacy or unreachable endpoint). */
    private readonly capabilitiesByEndpoint: Record<
      string,
      CapabilitiesWire | 'down'
    >,
  ) {}

  probe = (endpoint: string): Promise<CapabilitiesWire> => {
    this.probes.push(endpoint);
    const answer = this.capabilitiesByEndpoint[endpoint];
    if (answer === undefined || answer === 'down')
      return Promise.reject(new Error(`no condell answer from ${endpoint}`));
    return Promise.resolve(answer);
  };

  endpoint = (endpoint: string): StreamControlClient => ({
    capabilities: () => this.probe(endpoint),
    apply: (order, token) => {
      const refusal = this.refusals.get(endpoint);
      if (refusal) return Promise.reject(refusal);
      this.applied.push({ endpoint, order: structuredClone(order), token });
      return Promise.resolve({
        stream_id: order.stream_id,
        generation: order.generation,
        state: 'ACCEPTED',
        ...this.answers.get(endpoint),
      });
    },
    stop: (streamId, generation, token) => {
      const refusal = this.stopRefusals.get(endpoint);
      if (refusal) return Promise.reject(refusal);
      this.stopped.push({ endpoint, streamId, generation, token });
      return Promise.resolve();
    },
  });
}

/** A condell/v1 answer for a service that serves these roles and ingests on this RTMP address. */
export function condellCapabilities(
  roles: CapabilitiesWire['roles'],
  ingestRtmpUrl?: string,
): CapabilitiesWire {
  return {
    contract: 'condell/v1',
    roles,
    ingest_rtmp_url: ingestRtmpUrl,
  };
}

export const TV_ENDPOINTS = {
  alana: 'https://alana.example',
  croccante: 'https://croccante.example',
  copacabana: 'https://copacabana.example',
} as const;

export const COPACABANA_INGEST = 'rtmp://copacabana.example/ingest';
export const CROCCANTE_INGEST = 'rtmp://croccante.example/ingest';
export const TEMPLATE_URL = 'https://templates.example/overlay';

/** Fifth Bell's verified template manifest: its entrypoint is Brokaw's page, parameters as the manifest declares them. */
export const FIFTH_BELL_ENTRYPOINT =
  'https://cdn.fifthbell.com/html/program-releases/0.1.90/index.html';

export function fifthBellManifest(
  entrypointUrl = FIFTH_BELL_ENTRYPOINT,
): NonNullable<ProgramChain['templateManifest']> {
  return {
    entrypointUrl,
    control: {
      runtimeParameters: { programId: 'programId', apiBaseUrl: 'apiBaseUrl' },
    },
  };
}

/** The full television chain: render (Alana), distribute (Croccante), deliver (Copacabana), one external target. */
export function fullTvProgram(
  programId = 'modoitaliano.tv',
  overrides: Partial<ProgramChain['chain']> = {},
): ProgramChain {
  return {
    programId,
    type: 'tv',
    templateUrl: TEMPLATE_URL,
    templateManifest: null,
    chain: {
      renderService: 'alana',
      renderUrl: TV_ENDPOINTS.alana,
      distributeUrl: TV_ENDPOINTS.croccante,
      deliverUrl: TV_ENDPOINTS.copacabana,
      externalTargets: [
        {
          id: 'youtube',
          url: 'rtmps://a.rtmp.youtube.com/live2',
          keyRef: {
            secretId: 'alcantara/targets/youtube',
            field: 'streamKey',
          },
        },
      ],
      leaseSeconds: 90,
      ...overrides,
    },
  };
}

/** The capabilities of the three services of the full chain, each serving its own role. */
export function fullTvCapabilities(): Record<string, CapabilitiesWire> {
  return {
    [TV_ENDPOINTS.alana]: condellCapabilities(['RENDER']),
    [TV_ENDPOINTS.croccante]: condellCapabilities(
      ['DISTRIBUTE'],
      CROCCANTE_INGEST,
    ),
    [TV_ENDPOINTS.copacabana]: condellCapabilities(
      ['DELIVER'],
      COPACABANA_INGEST,
    ),
  };
}

export function fakeClock(start = 1_000_000) {
  const clock = {
    t: start,
    now: () => clock.t,
    advance: (ms: number) => {
      clock.t += ms;
    },
  };
  return clock;
}

export function fakeLog() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}
