import { Module } from '@nestjs/common';
import { NoReadinessTakeGate, TAKE_GATE } from './take-gate';

/**
 * Binds `TAKE_GATE` for the routes TAKE (gaulatti/alcantara#899). Readiness-gated TAKE (#8) owns this file: it binds
 * its own gate here, and the routes code is unchanged.
 */
@Module({
  providers: [{ provide: TAKE_GATE, useClass: NoReadinessTakeGate }],
  exports: [TAKE_GATE],
})
export class TakeGateModule {}
