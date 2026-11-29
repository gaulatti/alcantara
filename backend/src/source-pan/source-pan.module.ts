import { SourcePanMcpTools } from '../mcp/capabilities/source-pan';
import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SourcePanController } from './source-pan.controller';
import { SourcePanService } from './source-pan.service';

@Module({
  controllers: [SourcePanController],
  providers: [SourcePanService, SourcePanMcpTools, PrismaService],
  exports: [SourcePanService],
})
export class SourcePanModule {}
