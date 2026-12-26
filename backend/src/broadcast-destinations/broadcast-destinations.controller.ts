import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { RequirePermission } from '../auth/require-permission.decorator';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { BroadcastDestinationsService } from './broadcast-destinations.service';
import { BroadcastDestinationKeysService } from './broadcast-destination-keys.service';
import { BroadcastIngestService } from './broadcast-ingest.service';
import {
  BroadcastTakeoverService,
  isTakeoverId,
} from './broadcast-takeover.service';
import { DestinationTestService } from './destination-test.service';

type AuthorizedRequest = { user: { sub: string } };
type TeamRequest = {
  user: { sub: string; authorization: { teamId: number } };
};

@Controller('broadcast')
export class BroadcastDestinationsController {
  constructor(
    private readonly service: BroadcastDestinationsService,
    private readonly ingest: BroadcastIngestService,
    private readonly keys: BroadcastDestinationKeysService,
    private readonly testing: DestinationTestService,
    // Optional so the many specs that build this controller by hand keep compiling; the module always provides it.
    @Optional() private readonly takeover?: BroadcastTakeoverService,
  ) {}

  @Get('destinations')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.view)
  async listDestinations(
    @Req() request: TeamRequest,
    @Query('takeover') takeover?: string,
  ) {
    const team = request.user.authorization.teamId;
    const destinations = await this.service.listDestinations(team);
    // The desktop studio asks for the takeover destinations too (broadcast-takeover.service.ts).
    if (takeover !== '1') return destinations;
    return [...destinations, ...((await this.takeover?.list(team)) ?? [])];
  }

  @Get('destinations/catalog')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  listCatalog(@Req() request: TeamRequest) {
    return this.service.listCatalog(request.user.authorization.teamId);
  }

  /** Adds a destination by service, name and stream key; the backend writes the secret. */
  @Post('destinations')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  @Header('Cache-Control', 'no-store')
  addDestination(
    @Body() body: Record<string, unknown>,
    @Req() request: TeamRequest,
  ) {
    return this.keys.add(
      body,
      request.user.authorization.teamId,
      request.user.sub,
    );
  }

  /** The ingest address and key of one destination, for the desktop studio at Go live. */
  @Post('destinations/:destinationId/ingest')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  issueIngest(
    @Param('destinationId') destinationId: string,
    @Req() request: TeamRequest,
  ) {
    if (this.takeover && isTakeoverId(destinationId))
      return this.takeover.issue(
        destinationId,
        request.user.sub,
        request.user.authorization.teamId,
      );
    return this.ingest.issue(
      destinationId,
      request.user.sub,
      request.user.authorization.teamId,
    );
  }

  /** Asks the destination's ingest whether it accepts the saved key, sending no media. */
  @Post('destinations/:destinationId/test')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  testDestination(
    @Param('destinationId') destinationId: string,
    @Req() request: TeamRequest,
  ) {
    return this.testing.test(
      destinationId,
      request.user.sub,
      request.user.authorization.teamId,
    );
  }

  @Put('destinations/order')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  reorderDestinations(
    @Body() body: { destinationIds?: unknown },
    @Req() request: TeamRequest,
  ) {
    return this.service.reorderDestinations(
      body.destinationIds,
      request.user.authorization.teamId,
    );
  }

  /** Writes a new version of the destination's key and pins it. */
  @Put('destinations/:destinationId/key')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  @Header('Cache-Control', 'no-store')
  replaceKey(
    @Param('destinationId') destinationId: string,
    @Body() body: Record<string, unknown>,
    @Req() request: TeamRequest,
  ) {
    return this.keys.replaceKey(
      destinationId,
      body,
      request.user.authorization.teamId,
      request.user.sub,
    );
  }

  @Put('destinations/:destinationId')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  renameDestination(
    @Param('destinationId') destinationId: string,
    @Body() body: Record<string, unknown>,
    @Req() request: TeamRequest,
  ) {
    return this.service.renameDestination(
      destinationId,
      body,
      request.user.authorization.teamId,
    );
  }

  @Post('destinations/:destinationId/retire')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  retireDestination(
    @Param('destinationId') destinationId: string,
    @Req() request: TeamRequest,
  ) {
    return this.service.setRetired(
      destinationId,
      true,
      request.user.authorization.teamId,
    );
  }

  @Post('destinations/:destinationId/restore')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.manage)
  restoreDestination(
    @Param('destinationId') destinationId: string,
    @Req() request: TeamRequest,
  ) {
    return this.service.setRetired(
      destinationId,
      false,
      request.user.authorization.teamId,
    );
  }

  @Get('programs/:programId')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.view)
  getProgramState(
    @Param('programId') programId: string,
    @Req() request: TeamRequest,
  ) {
    return this.service.getProgramState(
      programId,
      request.user.authorization.teamId,
    );
  }

  @Post('programs/:programId/reload')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.operate)
  reload(
    @Param('programId') programId: string,
    @Body() body: Record<string, unknown>,
    @Req() request: TeamRequest,
  ) {
    return this.service.reload(
      programId,
      body,
      request.user.sub,
      request.user.authorization.teamId,
    );
  }

  @Post('programs/:programId/start')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.operate)
  start(
    @Param('programId') programId: string,
    @Body() body: Record<string, unknown>,
    @Req() request: TeamRequest,
  ) {
    return this.service.start(
      programId,
      body,
      request.user.sub,
      request.user.authorization.teamId,
    );
  }

  @Post('programs/:programId/stop')
  @RequirePermission(ALCANTARA_PERMISSIONS.broadcast.operate)
  stop(
    @Param('programId') programId: string,
    @Body() body: Record<string, unknown>,
    @Req() request: AuthorizedRequest,
  ) {
    return this.service.stop(programId, body, request.user.sub);
  }
}
