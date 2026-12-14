import { Injectable } from '@nestjs/common';
import { PompeiiService } from '../auth/pompeii.service';
import { PrismaService } from '../prisma.service';
import { forTeam } from './scoped-prisma';

/** What the presenter services read and write presenter rows through. */
export type PresenterDb = Pick<PrismaService, 'presenter' | '$transaction'>;

/**
 * Presenter rows (gaulatti/alcantara#925) are a tenant model, so they are read and written through the tenancy module
 * (gaulatti/alcantara#122): the station team's rows only, on the scoped client (`forTeam`). Station team `0` means no
 * team is configured, which production refuses, and sees every row, as elsewhere.
 */
@Injectable()
export class PresenterAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pompeii: PompeiiService,
  ) {}

  /** The client confined to the station's team, or the unscoped client when no team is configured. */
  db(): PresenterDb {
    const teamId = this.pompeii.teamId;
    return teamId > 0
      ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
      : this.prisma;
  }
}
