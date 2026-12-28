import { Module } from '@nestjs/common';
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
import { CondellReconcilerScheduler } from '../condell/condell.providers';
import { CondellModule } from '../condell/condell.module';
import { MediaChainModule } from '../program/media-chain.module';

@Module({
  imports: [MediaChainModule, CondellModule],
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
    // alcantara#946-3: the Condell reconciler (CondellModule) is run by this scheduler. Inert unless
    // CONDELL_RECONCILER_ENABLED is 'true'.
    CondellReconcilerScheduler,
  ],
})
export class BroadcastDestinationsModule {}
