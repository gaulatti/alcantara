import { Module } from '@nestjs/common';
import { TakeGateModule } from './take-gate.module';

/**
 * Per-source Preview and Program routes (gaulatti/alcantara#899). This first part carries the contract and the TAKE
 * gate seam (`TakeGateModule`, which readiness-gated TAKE, #8, binds).
 */
@Module({
  imports: [TakeGateModule],
  exports: [TakeGateModule],
})
export class RoutesModule {}
