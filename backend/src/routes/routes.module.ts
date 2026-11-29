import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ProgramModule } from '../program/program.module';
import { WebrtcModule } from '../webrtc/webrtc.module';
import { RoutesController } from './routes.controller';
import { RoutesService } from './routes.service';
import { RoutesMcpTools } from '../mcp/capabilities/routes';
import { TakeGateModule } from './take-gate.module';

/**
 * Per-source Preview and Program routes (gaulatti/alcantara#899): the store, the API and the `routes_changed` event.
 * The TAKE gate is bound in `TakeGateModule`, which readiness-gated TAKE (#8) owns.
 */
@Module({
  imports: [TakeGateModule, ProgramModule, WebrtcModule],
  controllers: [RoutesController],
  providers: [RoutesService, PrismaService, RoutesMcpTools],
  exports: [TakeGateModule, RoutesService],
})
export class RoutesModule {}
