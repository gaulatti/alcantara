/**
 * The seam for readiness-gated TAKE (gaulatti/alcantara#899, calls #8): the routes TAKE asks `TAKE_GATE` whether
 * each source may go to Program, and refuses the whole TAKE (409, nothing changed) when any is not ready. #8 provides
 * its own `TakeGate` in its own module and binds it to `TAKE_GATE`; until then `NoReadinessTakeGate` answers that
 * readiness is not checked.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { SourceKey } from './routes.contract';

export interface SourceTakeCheck {
  sourceKey: SourceKey;
  ready: boolean;
  /** Why not, or that it was not checked: shown to the operator, never a secret or an identifier. */
  reason?: string;
}

export interface TakeGateOptions {
  /** A scene's TAKE also needs a guest's unmuted video (#900); a routes TAKE needs only an unmuted track. */
  requireVideo?: boolean;
}

export interface TakeGate {
  check(
    programId: string,
    sourceKeys: SourceKey[],
    options?: TakeGateOptions,
  ): Promise<SourceTakeCheck[]>;
}

export const TAKE_GATE = Symbol('TAKE_GATE');

export const READINESS_NOT_CHECKED = 'readiness not checked (#8)';

/** Lets every source through, saying so, until #8's gate replaces it. */
@Injectable()
export class NoReadinessTakeGate implements TakeGate {
  private readonly logger = new Logger(NoReadinessTakeGate.name);

  check(programId: string, sourceKeys: SourceKey[]) {
    if (sourceKeys.length) {
      this.logger.log(
        `TAKE of ${sourceKeys.length} source(s) on ${programId}: ${READINESS_NOT_CHECKED}`,
      );
    }
    return Promise.resolve(
      sourceKeys.map((sourceKey) => ({
        sourceKey,
        ready: true,
        reason: READINESS_NOT_CHECKED,
      })),
    );
  }
}
