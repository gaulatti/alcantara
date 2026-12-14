import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { PresenterAccess } from '../tenancy/presenter-access';
import { LiveSourceAuthAuditService } from './live-source-auth-audit.service';
import { LiveSourceAuthController } from './live-source-auth.controller';
import { PresenterAuthService } from './presenter-auth.service';
import { PresenterService } from './presenter.service';

/** gaulatti/alcantara#925: presenter logins, their on-air windows, and the live-source decision route. */
@Module({
  controllers: [LiveSourceAuthController],
  providers: [
    PrismaService,
    PresenterService,
    PresenterAuthService,
    LiveSourceAuthAuditService,
    PresenterAccess,
  ],
  exports: [PresenterService, PresenterAuthService],
})
export class PresentersModule {}
