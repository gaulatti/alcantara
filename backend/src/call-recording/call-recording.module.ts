import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { CallRecordingController } from './call-recording.controller';
import { CallRecordingService } from './call-recording.service';

@Module({
  controllers: [CallRecordingController],
  providers: [CallRecordingService, PrismaService],
})
export class CallRecordingModule {}
