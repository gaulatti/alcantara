import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma.service';
import { AlanaClient } from './alana.client';
import { BroadcastDestinationsController } from './broadcast-destinations.controller';
import { BroadcastDestinationsService } from './broadcast-destinations.service';
import { BroadcastDestinationKeysService } from './broadcast-destination-keys.service';
import { BroadcastIngestService } from './broadcast-ingest.service';
import { BroadcastTakeoverService } from './broadcast-takeover.service';
import { DestinationSecretsService } from './destination-secrets.service';
import { DestinationTestService } from './destination-test.service';
import { FillerBindingService } from '../filler/filler-binding.service';
import { BroadcastDestinationsMcpTools } from '../mcp/capabilities/destinations';
import {
  CondellReconcilerScheduler,
  createCondellReconciler,
  defaultSecretReader,
} from '../condell/condell.providers';
import { CondellReconciler } from '../condell/condell-reconciler';
import { MediaChainModule } from '../program/media-chain.module';

@Module({
  imports: [MediaChainModule],
  controllers: [BroadcastDestinationsController],
  providers: [
    BroadcastDestinationsMcpTools,
    BroadcastDestinationsService,
    BroadcastIngestService,
    BroadcastTakeoverService,
    BroadcastDestinationKeysService,
    DestinationSecretsService,
    DestinationTestService,
    AlanaClient,
    FillerBindingService,
    PrismaService,
    // alcantara#946-3: the Condell reconciler. Inert unless CONDELL_RECONCILER_ENABLED is 'true'.
    {
      provide: CondellReconciler,
      useFactory: (config: ConfigService, prisma: PrismaService) =>
        createCondellReconciler(config, prisma, defaultSecretReader()),
      inject: [ConfigService, PrismaService],
    },
    CondellReconcilerScheduler,
  ],
})
export class BroadcastDestinationsModule {}
