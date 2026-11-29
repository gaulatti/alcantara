import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { WebrtcModule } from '../webrtc/webrtc.module';
import { ReadinessTakeGate } from './readiness-take-gate';
import { TAKE_GATE } from './take-gate';

/**
 * Binds `TAKE_GATE` to readiness (gaulatti/alcantara#900, calls #8): a source must be ready to go to Program. The
 * routes code is unchanged; only this binding moved from `NoReadinessTakeGate`.
 */
@Module({
  imports: [WebrtcModule],
  providers: [
    PrismaService,
    { provide: TAKE_GATE, useClass: ReadinessTakeGate },
  ],
  exports: [TAKE_GATE],
})
export class TakeGateModule {}
