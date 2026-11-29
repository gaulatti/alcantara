import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { WebrtcController } from './webrtc.controller';
import { WebrtcService } from './webrtc.service';
import { CallChatController } from './call-chat.controller';
import { CallChatService } from './call-chat.service';
import { ReturnRouterController } from './return-router.controller';
import { ReturnRouterService } from './return-router.service';
import { WebrtcMcpTools } from '../mcp/capabilities/webrtc';
import { RendererKeysModule } from '../renderer-keys/renderer-keys.module';

@Module({
  // The per-program renderer credential the calls endpoints check (gaulatti/alcantara#884).
  imports: [RendererKeysModule],
  controllers: [WebrtcController, ReturnRouterController, CallChatController],
  providers: [
    WebrtcMcpTools,
    WebrtcService,
    ReturnRouterService,
    CallChatService,
    PrismaService,
  ],
  // The dead-air watchdog asks who is on air through calls (radio/dead-air-watchdog.module.ts).
  exports: [WebrtcService],
})
export class WebrtcModule {}
