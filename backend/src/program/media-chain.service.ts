import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { validProgramId } from './program-id';
import {
  EMPTY_MEDIA_CHAIN,
  mediaChainFromRow,
  parseMediaChainInput,
  type MediaChainConfig,
} from './media-chain';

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
}

function normalizeProgramId(programId: string): string {
  const normalized = validProgramId(programId);
  if (normalized === null)
    throw new BadRequestException('programId is invalid');
  return normalized;
}
