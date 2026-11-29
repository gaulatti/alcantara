import { Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { CallRecordingService } from './call-recording.service';

type OperatorRequest = { user: { sub: string } };

@Controller('webrtc/rooms/:programId/recording')
@RequirePermission(ALCANTARA_PERMISSIONS.webrtc.read)
export class CallRecordingController {
  constructor(private readonly recordings: CallRecordingService) {}

  @Get()
  status(@Param('programId') programId: string) {
    return this.recordings.status(programId);
  }

  @Post('start')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  start(
    @Req() request: OperatorRequest,
    @Param('programId') programId: string,
  ) {
    return this.recordings.start(programId, request.user.sub);
  }

  @Post('stop')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  stop(@Req() request: OperatorRequest, @Param('programId') programId: string) {
    return this.recordings.stop(programId, request.user.sub);
  }
}
