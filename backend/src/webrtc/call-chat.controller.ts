import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { Public } from '../auth/public.decorator';
import { RequirePermission } from '../auth/require-permission.decorator';
import { CallChatService } from './call-chat.service';

/** The call chat (gaulatti/alcantara#895). The guest routes are authorized by the guest's own call session. */
@Controller('webrtc')
@RequirePermission(ALCANTARA_PERMISSIONS.webrtc.read)
export class CallChatController {
  constructor(private readonly chat: CallChatService) {}

  @Get('chat')
  list(@Query('programId') programId: string) {
    return this.chat.listForStudio(programId);
  }

  @Post('chat')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  send(@Body() body: Record<string, unknown>) {
    return this.chat.sendFromStudio(body ?? {});
  }

  @Post('session/chat')
  @Public()
  listForGuest(@Body() body: Record<string, unknown>) {
    return this.chat.listForGuest(body?.sessionToken);
  }

  @Post('session/chat/send')
  @Public()
  sendFromGuest(@Body() body: Record<string, unknown>) {
    return this.chat.sendFromGuest(body ?? {});
  }
}
