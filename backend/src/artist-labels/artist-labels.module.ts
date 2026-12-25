import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ArtistLabelsMcpTools } from '../mcp/capabilities/artist-labels';
import { ArtistLabelsController } from './artist-labels.controller';
import { ArtistLabelsService } from './artist-labels.service';
import { SongLabelsController } from './song-labels.controller';
import { SongLabelsService } from './song-labels.service';

@Module({
  controllers: [ArtistLabelsController, SongLabelsController],
  providers: [
    ArtistLabelsMcpTools,
    ArtistLabelsService,
    SongLabelsService,
    PrismaService,
  ],
  exports: [ArtistLabelsService, SongLabelsService],
})
export class ArtistLabelsModule {}
