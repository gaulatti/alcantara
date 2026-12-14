import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { PresenterAccess } from '../tenancy/presenter-access';
import {
  createDummyPresenterHash,
  verifyPresenterPassword,
} from './presenter-password';
import { localWeekdayAndMinute, windowContains } from './presenter-time';
import {
  LiveSourceAuthAuditService,
  type LiveSourceAuthOutcome,
} from './live-source-auth-audit.service';

export interface LiveSourceAuthDecision {
  allowed: boolean;
  displayName?: string;
}

interface WindowRow {
  programStateId: number;
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
}

/**
 * The live-source login decision (gaulatti/alcantara#925). Allowed only when the presenter exists, is
 * active, the password matches, and now is in one of the presenter's windows (or anyTime). A window is
 * read in its program's RadioDaypartGrid time zone. Every decision is audited before it is returned;
 * the reason goes only to the audit row, and a denial is always `{allowed:false}`.
 */
@Injectable()
export class PresenterAuthService {
  private readonly dummyHash: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: LiveSourceAuthAuditService,
    private readonly presenters: PresenterAccess,
  ) {
    // Started once, so an unknown login's verify costs what a real verify costs.
    this.dummyHash = createDummyPresenterHash();
    this.dummyHash.catch(() => undefined);
  }

  async decide(
    login: string,
    password: string,
    now: Date = new Date(),
  ): Promise<LiveSourceAuthDecision> {
    const presenter = await this.lookup(login.trim().toLowerCase());
    let outcome: LiveSourceAuthOutcome;
    if (!presenter) {
      await this.verifyDummy(password);
      outcome = 'unknown_user';
    } else if (!presenter.active) {
      await this.verifyDummy(password);
      outcome = 'inactive';
    } else if (
      !(await verifyPresenterPassword(password, presenter.passwordHash))
    ) {
      outcome = 'wrong_password';
    } else if (
      presenter.anyTime ||
      (await this.inWindow(presenter.windows, now))
    ) {
      outcome = 'allowed';
    } else {
      outcome = 'out_of_window';
    }
    await this.audit.record(outcome, presenter?.id ?? null);
    return outcome === 'allowed' && presenter
      ? { allowed: true, displayName: presenter.name }
      : { allowed: false };
  }

  private async lookup(login: string) {
    try {
      return await this.presenters.db().presenter.findUnique({
        where: { login },
        select: {
          id: true,
          name: true,
          active: true,
          anyTime: true,
          passwordHash: true,
          windows: {
            select: {
              programStateId: true,
              dayOfWeek: true,
              startMinute: true,
              endMinute: true,
            },
          },
        },
      });
    } catch {
      throw new ServiceUnavailableException(
        'Live-source authorization is unavailable.',
      );
    }
  }

  private async verifyDummy(password: string): Promise<void> {
    await verifyPresenterPassword(password, await this.dummyHash);
  }

  /** Whether any window holds now, each read in its own program's time zone; a program with no grid never matches. */
  private async inWindow(windows: WindowRow[], now: Date): Promise<boolean> {
    if (!windows.length) return false;
    const programIds = [
      ...new Set(windows.map((window) => window.programStateId)),
    ];
    let grids: Array<{ programStateId: number; timeZone: string }>;
    try {
      grids = await this.prisma.radioDaypartGrid.findMany({
        where: { programStateId: { in: programIds } },
        select: { programStateId: true, timeZone: true },
      });
    } catch {
      throw new ServiceUnavailableException(
        'Live-source authorization is unavailable.',
      );
    }
    const zones = new Map(
      grids.map((grid) => [grid.programStateId, grid.timeZone]),
    );
    return windows.some((window) => {
      const zone = zones.get(window.programStateId);
      if (!zone) return false;
      const local = localWeekdayAndMinute(now, zone);
      return local !== null && windowContains(window, local);
    });
  }
}
