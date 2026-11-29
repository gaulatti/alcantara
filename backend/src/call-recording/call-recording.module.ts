import { Module } from '@nestjs/common';
import { CallRecordingMcpTools } from '../mcp/capabilities/call-recording';
import { PrismaService } from '../prisma.service';
import { CallRecordingController } from './call-recording.controller';
import { CallRecordingService } from './call-recording.service';

@Module({
  controllers: [CallRecordingController],
  providers: [CallRecordingService, CallRecordingMcpTools, PrismaService],
})
export class CallRecordingModule {}
