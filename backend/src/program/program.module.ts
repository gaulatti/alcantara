import { Module, Global } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ProgramTeamAccess } from '../tenancy/program-team-access';
import { ProgramTeamInterceptor } from '../tenancy/program-team.interceptor';
import { ProgramController } from './program.controller';
import { ProgramService } from './program.service';
import { SceneAssetScope } from './scene-asset-scope';
import { ProgramRealtimeService } from './program.realtime.service';
import { FlightService } from './flight.service';
import { OperatorChangeModule } from '../operator-change/operator-change.module';
import { PrismaService } from '../prisma.service';
import { ProgramTemplateService } from './program-template.service';
import { FlightMcpTools } from '../mcp/capabilities/flight';
import { ProgramMcpTools } from '../mcp/capabilities/program';
import { SongLeavesMcpTools } from '../mcp/capabilities/song-leaves';
import { RecipeMcpTools } from '../mcp/capabilities/recipes';
import { RecipesController } from './recipes.controller';
import { RecipesService } from './recipes.service';
import { SimulcastController } from './simulcast.controller';
import { SimulcastService } from './simulcast.service';
import { SimulcastMcpTools } from '../mcp/capabilities/simulcast';
import { RadioClocksController } from './radio-clocks.controller';
import { RadioClocksService } from './radio-clocks.service';
import { RadioDaypartsController } from './radio-dayparts.controller';
import { RadioDaypartsService } from './radio-dayparts.service';
import { RadioDaypartPlanner } from './radio-daypart-planner.service';
import { DaypartMcpTools } from '../mcp/capabilities/dayparts';
import {
  ARTIST_LABEL_LOOKUP,
  type ArtistLabelLookup,
} from './artist-label-lookup';
import { ArtistLabelsModule } from '../artist-labels/artist-labels.module';
import { ArtistLabelsService } from '../artist-labels/artist-labels.service';
import { SongLabelsService } from '../artist-labels/song-labels.service';
import { RendererKeysModule } from '../renderer-keys/renderer-keys.module';
import { GalleriesController } from '../galleries/galleries.controller';
import { GalleriesService } from '../galleries/galleries.service';
import { ManagedMetricsService } from '../observability/managed-metrics.service';

@Global()
@Module({
  imports: [ArtistLabelsModule, OperatorChangeModule, RendererKeysModule],
  controllers: [
    ProgramController,
    RecipesController,
    SimulcastController,
    RadioClocksController,
    RadioDaypartsController,
    GalleriesController,
  ],
  providers: [
    ProgramService,
    { provide: GalleriesService, useFactory: (metrics?: ManagedMetricsService) => new GalleriesService(metrics), inject: [{ token: ManagedMetricsService, optional: true }] },
    SceneAssetScope,
    ProgramRealtimeService,
    FlightService,
    ProgramTemplateService,
    ProgramMcpTools,
    SongLeavesMcpTools,
    FlightMcpTools,
    RecipesService,
    RecipeMcpTools,
    SimulcastService,
    SimulcastMcpTools,
    RadioClocksService,
    RadioDaypartsService,
    RadioDaypartPlanner,
    DaypartMcpTools,
    // Here, so it shares this module's database client.
    ProgramTeamAccess,
    { provide: APP_INTERCEPTOR, useClass: ProgramTeamInterceptor },
    // gaulatti/alcantara#427: the song recipe finds the artist's label through #423's service. A song
    // with no team is the deployment's own, which that service scopes as team 0.
    {
      provide: ARTIST_LABEL_LOOKUP,
      useFactory: (
        labels: ArtistLabelsService,
        songLabels: SongLabelsService,
      ): ArtistLabelLookup => ({
        artistLabelFor: (teamId, artist) =>
          labels.artistLabelFor(teamId ?? 0, artist),
        songLabelsFor: (songId) => songLabels.songLabelsFor(songId),
      }),
      inject: [ArtistLabelsService, SongLabelsService],
    },
    PrismaService,
  ],
  exports: [
    ProgramService,
    ProgramRealtimeService,
    FlightService,
    ProgramTeamAccess,
  ],
})
export class ProgramModule {}
