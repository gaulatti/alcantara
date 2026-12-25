import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { SongLabelsService } from './song-labels.service';

type TeamRequest = { user: { authorization: { teamId: number } } };

/** The media labels attached to a song, in order: one per artist of a duet. */
@Controller('song-labels')
export class SongLabelsController {
  constructor(private readonly songLabels: SongLabelsService) {}

  @Get()
  @RequirePermission(ALCANTARA_PERMISSIONS.media.read)
  list(@Req() request: TeamRequest) {
    return this.songLabels.list(request.user.authorization.teamId);
  }

  @Put()
  @RequirePermission(ALCANTARA_PERMISSIONS.media.manage)
  set(
    @Body() body: { songId?: unknown; labelIds?: unknown },
    @Req() request: TeamRequest,
  ) {
    return this.songLabels.set(
      request.user.authorization.teamId,
      body?.songId,
      body?.labelIds,
    );
  }
}
