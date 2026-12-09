import { Module } from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { ProgramModule } from '../program/program.module';
import { LiveStoriesController } from './live-stories.controller';
import { LiveStoriesService } from './live-stories.service';

@Module({
  imports: [ProgramModule],
  controllers: [LiveStoriesController],
  providers: [
    {
      provide: LiveStoriesService,
      useFactory: (metrics?: ManagedMetricsService) =>
        new LiveStoriesService(metrics),
      inject: [{ token: ManagedMetricsService, optional: true }],
    },
  ],
})
export class LiveStoriesModule {}
