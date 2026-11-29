import { SourcePanMcpTools } from '../mcp/capabilities/source-pan';
import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ProgramModule } from '../program/program.module';
import { SourcePanController } from './source-pan.controller';
import { SourcePanService } from './source-pan.service';

@Module({
  imports: [ProgramModule],
  controllers: [SourcePanController],
  providers: [SourcePanService, SourcePanMcpTools, PrismaService],
  exports: [SourcePanService],
})
export class SourcePanModule {}
