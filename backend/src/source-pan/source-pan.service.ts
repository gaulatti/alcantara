import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import {
  parsePan,
  parseSourceKey,
  type ProgramPans,
  type SourceKey,
  type SourcePan,
} from './source-pan.contract';

@Injectable()
export class SourcePanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly programs: ProgramService,
  ) {}

  /** Every stored pan of a program. A source with no row is centred and is not listed. */
  async list(programId: string): Promise<ProgramPans> {
    const rows = await this.prisma.sourcePan.findMany({
      where: { programId },
      orderBy: { sourceKey: 'asc' },
    });
    return {
      programId,
      pans: rows.map((row) => ({
        sourceKey: row.sourceKey as SourceKey,
        pan: row.pan,
        updatedAt: row.updatedAt.toISOString(),
      })),
    };
  }

  /** Stores one source's pan. Unknown keys and out-of-range positions are a 400, and nothing is written. */
  async set(
    programId: string,
    rawKey: unknown,
    rawPan: unknown,
  ): Promise<SourcePan> {
    const sourceKey = parseSourceKey(rawKey);
    if (!sourceKey)
      throw new BadRequestException(
        'sourceKey must be guest:<slot> or external:<id>',
      );
    const pan = parsePan(rawPan);
    if (pan === null)
      throw new BadRequestException('pan must be a number from -1 to 1');
    const row = await this.prisma.sourcePan.upsert({
      where: { programId_sourceKey: { programId, sourceKey } },
      create: { programId, sourceKey, pan },
      update: { pan },
    });
    // The Program output page places each source by these, so a change reaches it without a reload.
    const { pans } = await this.list(programId);
    this.programs.broadcastUpdate(programId, {
      type: 'pans_changed',
      programId,
      pans: pans.map((entry) => ({
        sourceKey: entry.sourceKey,
        pan: entry.pan,
      })),
    });
    return { sourceKey, pan: row.pan, updatedAt: row.updatedAt.toISOString() };
  }
}
