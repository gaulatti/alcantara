import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { PrismaService } from '../prisma.service';
import {
  PUBLISH_PAT_FIELD,
  PUBLISH_PAT_SECRET_ID,
} from '../condell/condell.providers';
import { condellStreamId } from '../condell/stream-id';
import type { IngestCredential } from './broadcast-ingest.service';

/**
 * Owner, 2026-12-25: "allow carmencita to takeover the broadcast with croccante if helix is down".
 *
 * The desktop studio (Carmencita) renders a program by itself and its Go live publishes to a destination's ingest
 * address with that destination's key. A takeover destination is a program's own place in the broadcast chain:
 * Croccante's ingest, published to with the chain's publish-only credential, the one the renderer (Alana) uses.
 * Croccante admits it when the program has no publisher, which is the case this exists for: the renderer is gone
 * and every output is on the standby card. Croccante then switches from the card to the studio's picture inside
 * the connections it already holds, so no destination reconnects.
 *
 * Nothing is stored: a takeover destination exists for every TV program that is switched to Broadcast, while
 * CONDELL_TAKEOVER_INGEST_URL names an address of Croccante's ingest that a studio can reach. Unset, there are none.
 * They are listed only when asked for (`?takeover=1`), so the console's own destination lists never show them.
 */
export const TAKEOVER_PREFIX = 'takeover--';
const TAKEOVER_POSITION = 1_000_000;

export interface TakeoverSecretClient {
  send(command: GetSecretValueCommand): Promise<{ SecretString?: string }>;
}

export interface TakeoverDestination {
  id: string;
  displayName: string;
  position: number;
  retired: false;
  takeover: true;
}

export function isTakeoverId(destinationId: string): boolean {
  return destinationId.startsWith(TAKEOVER_PREFIX);
}

/** `rtmp://host[:port]/application` or rtmps, without credentials, query or fragment; else none. */
export function takeoverIngestUrl(value: string | undefined): string {
  const text = (value ?? '').trim().replace(/\/+$/, '');
  try {
    const url = new URL(text);
    if (
      (url.protocol === 'rtmp:' || url.protocol === 'rtmps:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/[A-Za-z0-9._-]+$/.test(url.pathname)
    )
      return text;
  } catch {
    // not an address
  }
  return '';
}

@Injectable()
export class BroadcastTakeoverService {
  /** Created on first use; a test replaces it. */
  secretClient: TakeoverSecretClient | undefined;

  constructor(private readonly prisma: PrismaService) {}

  private ingestUrl(): string {
    return takeoverIngestUrl(process.env.CONDELL_TAKEOVER_INGEST_URL);
  }

  private async programs(callerTeam: number): Promise<string[]> {
    const rows = await this.prisma.mediaChain.findMany({
      where: {
        broadcast: true,
        ...(callerTeam > 0 ? { program: { teamId: callerTeam } } : {}),
      },
      select: { programId: true },
      orderBy: { programId: 'asc' },
    });
    const tv = await this.prisma.programState.findMany({
      where: {
        programId: { in: rows.map((row) => row.programId) },
        type: 'tv',
      },
      select: { programId: true },
    });
    const isTv = new Set(tv.map((state) => state.programId));
    return rows.map((row) => row.programId).filter((id) => isTv.has(id));
  }

  async list(callerTeam = 0): Promise<TakeoverDestination[]> {
    if (!this.ingestUrl()) return [];
    return (await this.programs(callerTeam))
      .map((programId, index) => ({
        id: `${TAKEOVER_PREFIX}${condellStreamId(programId)}`,
        displayName: `Take over ${programId}`,
        position: TAKEOVER_POSITION + index,
        retired: false as const,
        takeover: true as const,
      }))
      .filter((entry) => entry.id.length <= 64);
  }

  /** The program's ingest in the chain and the publish credential. Audited before anything is returned. */
  async issue(
    destinationId: string,
    subject: string,
    callerTeam: number,
  ): Promise<IngestCredential> {
    const ingestUrl = this.ingestUrl();
    const streamId = destinationId.slice(TAKEOVER_PREFIX.length);
    const programId = ingestUrl
      ? (await this.programs(callerTeam)).find(
          (candidate) => condellStreamId(candidate) === streamId,
        )
      : undefined;
    if (!programId) {
      await this.audit(destinationId, subject, 'not_found');
      throw new NotFoundException('Destination not found');
    }
    let token: string;
    try {
      token = await this.publishToken();
    } catch {
      await this.audit(destinationId, subject, 'unavailable');
      throw new ServiceUnavailableException(
        'The destination credential is unavailable',
      );
    }
    await this.audit(destinationId, subject, 'issued');
    return {
      destinationId,
      displayName: `Take over ${programId}`,
      ingestUrl,
      // Croccante reads the credential from the publish name's `key` (croccante: control-server.py, publish-auth).
      streamKey: `${streamId}?key=${encodeURIComponent(token)}`,
    };
  }

  private async publishToken(): Promise<string> {
    const client = (this.secretClient ??= new SecretsManagerClient({
      region: process.env.AWS_REGION,
    }));
    const response = await client.send(
      new GetSecretValueCommand({
        SecretId:
          process.env.CONDELL_PUBLISH_SECRET_ID ?? PUBLISH_PAT_SECRET_ID,
      }),
    );
    const field = process.env.CONDELL_PUBLISH_SECRET_FIELD ?? PUBLISH_PAT_FIELD;
    const parsed: unknown = JSON.parse(response.SecretString ?? '');
    const token = (parsed as Record<string, unknown> | null)?.[field];
    if (typeof token !== 'string' || !token) throw new Error('no token');
    return token;
  }

  private async audit(
    destinationId: string,
    subject: string,
    outcome: 'issued' | 'not_found' | 'unavailable',
  ): Promise<void> {
    try {
      await this.prisma.broadcastIngestAccess.create({
        data: { teamId: null, destinationId, subject, outcome },
      });
    } catch {
      throw new ServiceUnavailableException(
        'The credential request could not be recorded',
      );
    }
  }
}
