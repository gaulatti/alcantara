import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IngressAudioEncodingPreset,
  IngressAudioOptions,
  IngressClient,
  IngressInput,
  IngressVideoEncodingPreset,
  IngressVideoOptions,
  TrackSource,
  type IngressInfo,
} from 'livekit-server-sdk';
import type { SourceTransport } from './external-source.security';

/**
 * What a source may be ingested over when EXTERNAL_SOURCE_INGRESS_TRANSPORTS
 * says nothing. RTMP is off because Ingress 1.5.0 logs the stream key, and SRT
 * because it is not certified (docs/adr-001-livekit-external-source-ingress.md).
 */
export const DEFAULT_INGRESS_TRANSPORTS = ['whip', 'hls', 'mp4'] as const;

/** The program room a source publishes into (the same name calls use). */
export const programRoomName = (programId: string) => `alcantara-${programId}`;

/** The one identity a source has in a room, and the stable routing input. */
export const sourceParticipantIdentity = (sourceId: string) =>
  `source-${sourceId}`;

export type IngressPhase =
  | 'inactive'
  | 'buffering'
  | 'publishing'
  | 'error'
  | 'complete';

export interface RunningIngress {
  ingressId: string;
  roomName: string;
  phase: IngressPhase;
  /** Where a publisher sends (push inputs only). */
  url: string;
  streamKey: string;
}

export interface IngressRequest {
  sourceId: string;
  name: string;
  programId: string;
  transport: SourceTransport;
  normalizationProfile: string;
  /** The address to pull, already checked (pull inputs only). */
  pullUrl?: string;
}

/** LiveKit's `IngressState.Status`, in its enum order (0 to 4). */
const PHASES: readonly IngressPhase[] = [
  'inactive',
  'buffering',
  'publishing',
  'error',
  'complete',
];

/** The LiveKit Ingress API, reduced to what the registry needs. */
@Injectable()
export class ExternalSourceIngress {
  private readonly logger = new Logger(ExternalSourceIngress.name);

  constructor(private readonly config: ConfigService) {}

  /** True where LiveKit is configured; without it nothing can be ingested. */
  configured(): boolean {
    return Boolean(this.apiUrl && this.apiKey && this.apiSecret);
  }

  enabled(transport: string): boolean {
    const raw = this.config.get<string>('EXTERNAL_SOURCE_INGRESS_TRANSPORTS');
    const list: readonly string[] =
      raw === undefined || raw.trim() === ''
        ? DEFAULT_INGRESS_TRANSPORTS
        : raw.split(',').map((item) => item.trim().toLowerCase());
    return list.includes(transport);
  }

  async create(request: IngressRequest): Promise<RunningIngress> {
    const whip = request.transport === 'whip';
    const input = whip
      ? IngressInput.WHIP_INPUT
      : request.transport === 'rtmp'
        ? IngressInput.RTMP_INPUT
        : IngressInput.URL_INPUT;
    const info = await this.client().createIngress(input, {
      name: request.name,
      roomName: programRoomName(request.programId),
      participantIdentity: sourceParticipantIdentity(request.sourceId),
      participantName: request.name,
      participantMetadata: JSON.stringify({
        kind: 'external-source',
        sourceId: request.sourceId,
      }),
      ...(request.pullUrl ? { url: request.pullUrl } : {}),
      // WHIP is forwarded as sent; every other input has to be transcoded.
      ...(whip
        ? { enableTranscoding: false }
        : {
            video: videoOptions(request.normalizationProfile),
            audio: audioOptions(),
          }),
    });
    return running(info);
  }

  /** Every ingress LiveKit holds, by ID. */
  async list(): Promise<Map<string, RunningIngress>> {
    const rows = await this.client().listIngress({});
    return new Map(rows.map((info) => [info.ingressId, running(info)]));
  }

  /** Deletes an ingress; one that is already gone is not an error. */
  async delete(ingressId: string): Promise<void> {
    try {
      await this.client().deleteIngress(ingressId);
    } catch (error) {
      if (!/not.?found|does not exist/i.test(message(error))) throw error;
      this.logger.debug(`ingress ${ingressId} was already gone`);
    }
  }

  private client(): IngressClient {
    return new IngressClient(this.apiUrl, this.apiKey, this.apiSecret);
  }

  private get apiUrl(): string {
    return (
      this.config.get<string>('LIVEKIT_API_URL') ??
      (this.config.get<string>('LIVEKIT_WS_URL') ?? '')
        .replace(/^wss:/, 'https:')
        .replace(/^ws:/, 'http:')
    );
  }

  private get apiKey(): string {
    return this.config.get<string>('LIVEKIT_API_KEY') ?? '';
  }

  private get apiSecret(): string {
    return this.config.get<string>('LIVEKIT_API_SECRET') ?? '';
  }
}

function running(info: IngressInfo): RunningIngress {
  return {
    ingressId: info.ingressId,
    roomName: info.roomName,
    phase: PHASES[info.state?.status ?? 0] ?? 'error',
    url: info.url,
    streamKey: info.streamKey,
  };
}

function videoOptions(profile: string): IngressVideoOptions {
  return new IngressVideoOptions({
    source: TrackSource.CAMERA,
    encodingOptions: {
      case: 'preset',
      value:
        profile === '1080p30'
          ? IngressVideoEncodingPreset.H264_1080P_30FPS_1_LAYER
          : IngressVideoEncodingPreset.H264_720P_30FPS_1_LAYER,
    },
  });
}

function audioOptions(): IngressAudioOptions {
  return new IngressAudioOptions({
    source: TrackSource.MICROPHONE,
    encodingOptions: {
      case: 'preset',
      value: IngressAudioEncodingPreset.OPUS_STEREO_96KBPS,
    },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
