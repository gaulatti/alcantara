import { parseSlate, type ProgramSlate } from './slate';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { validProgramId } from './program-id';
import {
  EMPTY_MEDIA_CHAIN,
  MEDIA_CHAIN_MAX_OUTPUTS,
  mediaChainFromRow,
  parseMediaChainInput,
  type MediaChainConfig,
} from './media-chain';

/** The field of a destination's secret that holds its stream key (the payload Croccante reads). */
const STREAM_KEY_FIELD = 'streamKey';

/** One saved broadcast destination, as a program sees it. */
export interface StreamTarget {
  id: string;
  displayName: string;
  service: string | null;
  enabled: boolean;
}

/**
 * alcantara#946-2: reads and writes a program's media chain. A read returns references only (a Secrets Manager
 * secret id and field per external target), never a key. A write replaces the whole chain.
 */
@Injectable()
export class MediaChainService {
  constructor(private readonly prisma: PrismaService) {}

  /** The chain of a program, or the empty chain when none is stored. */
  async get(programId: string): Promise<MediaChainConfig> {
    const normalized = normalizeProgramId(programId);
    const row = await this.prisma.mediaChain.findUnique({
      where: { programId: normalized },
    });
    return row ? mediaChainFromRow(row) : { ...EMPTY_MEDIA_CHAIN };
  }

  /** Validates and stores the whole chain of a program, which must exist. */
  async put(programId: string, input: unknown): Promise<MediaChainConfig> {
    const normalized = normalizeProgramId(programId);
    const chain = parseMediaChainInput(input);
    const program = await this.prisma.program.findUnique({
      where: { programId: normalized },
      select: { programId: true },
    });
    if (!program) throw new NotFoundException('Program not found');
    const data = {
      renderService: chain.renderService,
      renderUrl: chain.renderUrl,
      distributeUrl: chain.distributeUrl,
      deliverUrl: chain.deliverUrl,
      externalTargets: chain.externalTargets as unknown as object[],
      leaseSeconds: chain.leaseSeconds,
    };
    const row = await this.prisma.mediaChain.upsert({
      where: { programId: normalized },
      create: { programId: normalized, ...data },
      update: data,
    });
    return mediaChainFromRow(row);
  }

  /** Whether the program broadcasts: its opt-in, false when no chain row is stored. */
  async getBroadcast(programId: string): Promise<boolean> {
    const normalized = normalizeProgramId(programId);
    const row = await this.prisma.mediaChain.findUnique({
      where: { programId: normalized },
      select: { broadcast: true },
    });
    return row?.broadcast ?? false;
  }

  /**
   * Turns the program's broadcast on or off. A program with no chain row gets one with every hop empty: the
   * reconciler fills empty hops from the configured default chain.
   */
  async setBroadcast(programId: string, input: unknown): Promise<boolean> {
    const normalized = normalizeProgramId(programId);
    const enabled =
      typeof input === 'object' && input !== null
        ? (input as { enabled?: unknown }).enabled
        : undefined;
    if (typeof enabled !== 'boolean')
      throw new BadRequestException('enabled must be true or false');
    const program = await this.prisma.program.findUnique({
      where: { programId: normalized },
      select: { programId: true },
    });
    if (!program) throw new NotFoundException('Program not found');
    const row = await this.prisma.mediaChain.upsert({
      where: { programId: normalized },
      create: { programId: normalized, broadcast: enabled },
      update: { broadcast: enabled },
      select: { broadcast: true },
    });
    return row.broadcast;
  }

  /**
   * The saved broadcast destinations (YouTube, Twitch, ...) and whether this program streams to each. A destination
   * is offered when it is the caller's team's, is not retired and was added by service and key, so its address is
   * known. Never a key or a secret reference.
   */
  async listStreamTargets(
    programId: string,
    callerTeam = 0,
  ): Promise<StreamTarget[]> {
    const chain = await this.get(programId);
    const on = new Set(chain.externalTargets.map((target) => target.id));
    const rows = await this.prisma.broadcastDestination.findMany({
      where: {
        retiredAt: null,
        ...(callerTeam > 0 ? { teamId: callerTeam } : {}),
      },
      orderBy: { position: 'asc' },
    });
    return rows
      .filter((row) => row.ingestUrl)
      .map((row) => ({
        id: row.id,
        displayName: row.displayName,
        service: row.service,
        enabled: on.has(row.id),
      }));
  }

  /**
   * Starts or stops streaming this program to one saved destination: `{ enabled: boolean }`. It adds the
   * destination to, or removes it from, the chain's external targets, as its address and a reference to its key;
   * Croccante reads the key itself and relays while the program broadcasts. The rest of the chain is untouched.
   */
  async setStreamTarget(
    programId: string,
    destinationId: string,
    input: unknown,
    callerTeam = 0,
  ): Promise<StreamTarget[]> {
    const normalized = normalizeProgramId(programId);
    const enabled =
      typeof input === 'object' && input !== null
        ? (input as { enabled?: unknown }).enabled
        : undefined;
    if (typeof enabled !== 'boolean')
      throw new BadRequestException('enabled must be true or false');
    const program = await this.prisma.program.findUnique({
      where: { programId: normalized },
      select: { programId: true },
    });
    if (!program) throw new NotFoundException('Program not found');
    const chain = await this.get(normalized);
    const others = chain.externalTargets.filter(
      (target) => target.id !== destinationId,
    );
    let targets = others;
    if (enabled) {
      const destination = await this.prisma.broadcastDestination.findUnique({
        where: { id: destinationId },
      });
      if (
        !destination ||
        destination.retiredAt ||
        (callerTeam > 0 && destination.teamId !== callerTeam)
      )
        throw new NotFoundException('Destination not found');
      if (!destination.ingestUrl)
        throw new BadRequestException(
          'This destination has no address: set its service and key first',
        );
      if (others.length >= MEDIA_CHAIN_MAX_OUTPUTS - 1)
        throw new BadRequestException('Too many destinations for one program');
      targets = [
        ...others,
        {
          id: destination.id,
          url: destination.ingestUrl,
          keyRef: {
            secretId: destination.secretId,
            field: STREAM_KEY_FIELD,
          },
        },
      ];
    }
    await this.prisma.mediaChain.upsert({
      where: { programId: normalized },
      create: {
        programId: normalized,
        externalTargets: targets as unknown as object[],
      },
      update: { externalTargets: targets as unknown as object[] },
    });
    return this.listStreamTargets(normalized, callerTeam);
  }

  /**
   * Reconnects this program's output to one destination it streams to, for a destination that takes the feed but
   * shows nothing (YouTube stuck on "preparing", 2026-12-25). Only that output is closed and opened again.
   */
  async reconnectStreamTarget(
    programId: string,
    destinationId: string,
    callerTeam = 0,
  ): Promise<StreamTarget[]> {
    const normalized = normalizeProgramId(programId);
    const chain = await this.get(normalized);
    if (!chain.externalTargets.some((target) => target.id === destinationId))
      throw new NotFoundException(
        'This program does not stream to that destination',
      );
    const targets = chain.externalTargets.map((target) =>
      target.id === destinationId
        ? { ...target, reconnects: ((target.reconnects ?? 0) + 1) % 10000 || 1 }
        : target,
    );
    await this.prisma.mediaChain.update({
      where: { programId: normalized },
      data: { externalTargets: targets as unknown as object[] },
    });
    return this.listStreamTargets(normalized, callerTeam);
  }

  /** The program's no-source slate; Croccante's defaults when none is stored. */
  async getSlate(programId: string): Promise<ProgramSlate> {
    const normalized = normalizeProgramId(programId);
    const row = await this.prisma.mediaChain.findUnique({
      where: { programId: normalized },
      select: { slate: true },
    });
    return parseSlate(row?.slate ?? {}, false);
  }

  /** Sets the program's no-source slate. A program with no chain row gets one, off air until it opts in. */
  async setSlate(programId: string, input: unknown): Promise<ProgramSlate> {
    const normalized = normalizeProgramId(programId);
    const slate = parseSlate(input);
    const program = await this.prisma.program.findUnique({
      where: { programId: normalized },
      select: { programId: true },
    });
    if (!program) throw new NotFoundException('Program not found');
    const row = await this.prisma.mediaChain.upsert({
      where: { programId: normalized },
      create: { programId: normalized, slate: { ...slate } },
      update: { slate: { ...slate } },
      select: { slate: true },
    });
    return parseSlate(row.slate, false);
  }
}

function normalizeProgramId(programId: string): string {
  const normalized = validProgramId(programId);
  if (normalized === null)
    throw new BadRequestException('programId is invalid');
  return normalized;
}
