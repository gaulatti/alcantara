import { PlayoutModule } from './playout/playout.module';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ProgramModule } from './program/program.module';
import { ScenesModule } from './scenes/scenes.module';
import { LayoutsModule } from './layouts/layouts.module';
import { ChartsModule } from './charts/charts.module';
import { LiveStoriesModule } from './live-stories/live-stories.module';
import { UploadsModule } from './uploads/uploads.module';
import { SongsModule } from './songs/songs.module';
import { InstantsModule } from './instants/instants.module';
import { MediaModule } from './media/media.module';
import { MediaGroupsModule } from './media-groups/media-groups.module';
import { StingersModule } from './stingers/stingers.module';
import { RadioModule } from './radio/radio.module';
import { DeadAirWatchdogModule } from './radio/dead-air-watchdog.module';
import { AuthModule } from './auth/auth.module';
import { MetricsController } from './metrics.controller';
import { WebrtcModule } from './webrtc/webrtc.module';
import { SourcePanModule } from './source-pan/source-pan.module';
import { RendererKeysModule } from './renderer-keys/renderer-keys.module';
import { CallRecordingModule } from './call-recording/call-recording.module';
import { ObservabilityModule } from './observability/observability.module';
import { OperatorPreferencesModule } from './operator-preferences/operator-preferences.module';
import { BroadcastDestinationsModule } from './broadcast-destinations/broadcast-destinations.module';
import { FillerModule } from './filler/filler.module';
import { ExternalSourcesModule } from './external-sources/external-sources.module';
import { RoutesModule } from './routes/routes.module';
import { RecordingModule } from './recording/recording.module';
import { DatabaseBackupModule } from './database-backup/database-backup.module';
import { ArtistLabelsModule } from './artist-labels/artist-labels.module';
import { MediaAssetsModule } from './media-assets/media-assets.module';
import { AsRunModule } from './as-run/as-run.module';
import { MediaAnalysisModule } from './media-analysis/media-analysis.module';
import { McpModule } from './mcp/mcp.module';
import { AccessModule } from './access/access.module';
import { PresentersModule } from './presenters/presenters.module';

@Module({
  imports: [
    PlayoutModule,
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ObservabilityModule,
    AuthModule,
    ProgramModule,
    ScenesModule,
    LayoutsModule,
    ChartsModule,
    LiveStoriesModule,
    UploadsModule,
    SongsModule,
    InstantsModule,
    MediaModule,
    MediaGroupsModule,
    StingersModule,
    RadioModule,
    WebrtcModule,
    SourcePanModule,
    CallRecordingModule,
    RendererKeysModule,
    DeadAirWatchdogModule,
    OperatorPreferencesModule,
    BroadcastDestinationsModule,
    FillerModule,
    ExternalSourcesModule,
    RoutesModule,
    RecordingModule,
    DatabaseBackupModule,
    ArtistLabelsModule,
    MediaAssetsModule,
    AsRunModule,
    MediaAnalysisModule,
    // gaulatti/alcantara#224: /access and the access MCP capabilities.
    AccessModule,
    // gaulatti/alcantara#221: /mcp, /register and the OAuth discovery documents.
    McpModule,
    // gaulatti/alcantara#925: presenter logins and POST /radio/live-source/auth.
    PresentersModule,
  ],
  controllers: [AppController, MetricsController],
  providers: [AppService],
})
export class AppModule {}
