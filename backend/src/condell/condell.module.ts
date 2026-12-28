import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma.service';
import { CondellReconciler } from './condell-reconciler';
import { CondellRecorder } from './condell-recorder';
import {
  createCondell,
  defaultSecretReader,
  type CondellParts,
} from './condell.providers';

const CONDELL_PARTS = Symbol('CONDELL_PARTS');

/**
 * alcantara#946-3, croccante#68: the Condell reconciler and the recorder that rides on its Distribute order, built
 * once and shared by the modules that use them (broadcast destinations, recording). Inert unless
 * CONDELL_RECONCILER_ENABLED is 'true'.
 */
@Module({
  providers: [
    PrismaService,
    {
      provide: CONDELL_PARTS,
      useFactory: (config: ConfigService, prisma: PrismaService) =>
        createCondell(config, prisma, defaultSecretReader()),
      inject: [ConfigService, PrismaService],
    },
    {
      provide: CondellReconciler,
      useFactory: (parts: CondellParts) => parts.reconciler,
      inject: [CONDELL_PARTS],
    },
    {
      provide: CondellRecorder,
      useFactory: (parts: CondellParts) => parts.recorder,
      inject: [CONDELL_PARTS],
    },
  ],
  exports: [CondellReconciler, CondellRecorder],
})
export class CondellModule {}
