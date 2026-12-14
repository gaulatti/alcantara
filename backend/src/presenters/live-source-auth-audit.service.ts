import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

/** The closed set of login outcomes (gaulatti/alcantara#925). */
export type LiveSourceAuthOutcome =
  | 'allowed'
  | 'unknown_user'
  | 'inactive'
  | 'wrong_password'
  | 'out_of_window';

/**
 * Writes one LiveSourceAuthAudit row per login decision. Fail-closed: when the row cannot be written
 * the caller must not allow the login. The row carries the outcome and the presenter only, never a
 * password, a hash or the service credential, and nothing is logged.
 */
@Injectable()
export class LiveSourceAuthAuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    outcome: LiveSourceAuthOutcome,
    presenterId: number | null,
  ): Promise<void> {
    try {
      await this.prisma.liveSourceAuthAudit.create({
        data: { outcome, presenterId },
      });
    } catch {
      throw new ServiceUnavailableException(
        'Live-source authorization is unavailable.',
      );
    }
  }
}
