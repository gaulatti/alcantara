import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { MediaChainMcpTools } from '../mcp/capabilities/media-chain';
import { MediaChainController } from './media-chain.controller';
import { MediaChainService } from './media-chain.service';

/**
 * alcantara#946-2: the media chain of a program, its routes and its MCP tools. Its own module, so the program module's
 * wiring is unchanged; the broadcast-destinations module imports it, beside the Condell reconciler that reads it.
 */
@Module({
  controllers: [MediaChainController],
  providers: [MediaChainService, MediaChainMcpTools, PrismaService],
})
export class MediaChainModule {}
