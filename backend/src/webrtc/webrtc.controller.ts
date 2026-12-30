import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { Public } from '../auth/public.decorator';
import { RequirePermission } from '../auth/require-permission.decorator';
import type { CanonicalIdentity } from '../identity/principals';
import { WebrtcService } from './webrtc.service';

type OperatorRequest = {
  user: { sub: string; principalId: string | null };
};

function identityFrom(request: OperatorRequest): CanonicalIdentity {
  return {
    subject: request.user.sub,
    principalId: request.user.principalId,
  };
}

@Controller('webrtc')
@RequirePermission(ALCANTARA_PERMISSIONS.webrtc.read)
export class WebrtcController {
  constructor(private readonly webrtc: WebrtcService) {}

  @Get('config')
  @Public()
  config() {
    return this.webrtc.getPublicConfig();
  }

  @Get('invitations')
  listInvitations() {
    return this.webrtc.listInvitations();
  }

  @Post('invitations')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  createInvitation(
    @Req() request: OperatorRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createInvitation(identityFrom(request), body);
  }

  @Post('invitations/:id/replace')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  replaceInvitation(@Req() request: OperatorRequest, @Param('id') id: string) {
    return this.webrtc.replaceInvitation(identityFrom(request), id);
  }

  @Delete('invitations/:id')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  revokeInvitation(@Req() request: OperatorRequest, @Param('id') id: string) {
    return this.webrtc.revokeInvitation(identityFrom(request), id);
  }

  @Post('rooms/:programId/host-mic/mute')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  muteHostMic(@Param('programId') programId: string) {
    return this.webrtc.muteHostMic(programId);
  }

  @Post('invitations/:id/admit')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  admitGuest(@Req() request: OperatorRequest, @Param('id') id: string) {
    return this.webrtc.admitGuest(identityFrom(request), id);
  }

  @Post('invitations/:id/decline')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  declineGuest(@Req() request: OperatorRequest, @Param('id') id: string) {
    return this.webrtc.declineGuest(identityFrom(request), id);
  }

  @Post('invitations/:id/screening-token')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  screeningToken(@Req() request: OperatorRequest, @Param('id') id: string) {
    return this.webrtc.createScreeningToken(identityFrom(request), id);
  }

  @Patch('invitations/:id/return')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  updateReturn(
    @Req() request: OperatorRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.updateReturn(identityFrom(request), id, body);
  }

  /** `{ slug }`: sets, changes or (null) clears an invitation's custom link, /join/<slug>. */
  @Patch('invitations/:id/link')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  setInvitationLink(
    @Req() request: OperatorRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.setInvitationLink(identityFrom(request), id, body);
  }

  /** `{ displayName }`: renames a guest, also while they are in the call. */
  @Patch('invitations/:id/name')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  renameGuest(
    @Req() request: OperatorRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.renameGuest(identityFrom(request), id, body);
  }

  @Post('join')
  @Public()
  join(@Body() body: Record<string, unknown>) {
    return this.webrtc.redeemInvitation(
      body.invitation,
      body.sessionToken,
      body.slug,
    );
  }

  @Post('join/failure')
  @Public()
  joinFailure(@Body() body: Record<string, unknown>) {
    return this.webrtc.reportJoinFailure(
      body.invitation,
      body.reason,
      body.slug,
    );
  }

  @Post('operator-report')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  operatorReport(@Body() body: Record<string, unknown>) {
    return this.webrtc.reportOperatorCall(body.result, body.icePath);
  }

  @Post('session/heartbeat')
  @Public()
  heartbeat(@Body() body: Record<string, unknown>) {
    return this.webrtc.heartbeat(body.sessionToken, body.telemetry);
  }

  /** The guest's own cue and studio mute, read with their session token. */
  @Post('session/on-air')
  @Public()
  guestOnAir(@Body() body: Record<string, unknown>) {
    return this.webrtc.guestOnAir(body.sessionToken);
  }

  /** A guest's own name, changed with their session token: no other invitation can be reached. */
  @Post('session/name')
  @Public()
  renameSelf(@Body() body: Record<string, unknown>) {
    return this.webrtc.renameSelf(body.sessionToken, body.displayName);
  }

  @Post('commands/:commandId/ack')
  @Public()
  acknowledge(
    @Param('commandId') commandId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.acknowledgeCommand(
      body.sessionToken,
      commandId,
      body.status,
    );
  }

  @Get('rooms/:programId/participants')
  listParticipants(@Param('programId') programId: string) {
    return this.webrtc.listParticipants(programId);
  }

  /** The host's microphone on air, one per program (alcantara#879): see createHostMicToken. */
  @Post('host-mic-token')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  hostMicToken(
    @Req() request: OperatorRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createHostMicToken(
      body.programId,
      request.user.principalId,
    );
  }

  @Post('operator-token')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  operatorToken(
    @Req() request: OperatorRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createOperatorToken(
      identityFrom(request),
      body.programId,
    );
  }

  @Post('desktop-program-feed-token')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  desktopProgramFeedToken(
    @Req() request: OperatorRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createDesktopProgramFeedToken(
      identityFrom(request),
      body.programId,
    );
  }

  /** The on-air monitor's subscribe-only token: see createProgramMonitorToken. */
  @Post('program-monitor-token')
  programMonitorToken(
    @Req() request: OperatorRequest,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createProgramMonitorToken(
      identityFrom(request),
      body.programId,
    );
  }

  @Post('rooms/:programId/participants/:identity/control')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  controlParticipant(
    @Param('programId') programId: string,
    @Param('identity') identity: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.controlParticipant(programId, identity, body);
  }

  @Delete('rooms/:programId/participants/:identity')
  @RequirePermission(ALCANTARA_PERMISSIONS.webrtc.operate)
  removeParticipant(
    @Req() request: OperatorRequest,
    @Param('programId') programId: string,
    @Param('identity') identity: string,
  ) {
    return this.webrtc.removeParticipant(
      identityFrom(request),
      programId,
      identity,
    );
  }

  @Post('renderer-token')
  @Public()
  rendererToken(
    @Headers('x-renderer-key') rendererKey: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createRendererToken(
      rendererKey,
      body.programId,
      body.role,
    );
  }

  @Post('renderer-state')
  @Public()
  rendererState(
    @Headers('x-renderer-key') rendererKey: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.getRendererState(rendererKey, body.programId);
  }

  @Post('renderer-source-token')
  @Public()
  rendererSourceToken(
    @Headers('x-renderer-key') rendererKey: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.createRendererSourceToken(rendererKey, body.programId);
  }

  /** For the public output forwarder (renderer key): what is on Program. */
  @Post('public-output-state')
  @Public()
  publicOutputState(
    @Headers('x-renderer-key') rendererKey: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webrtc.getPublicOutputState(rendererKey, body.programId);
  }

  /** For the public on-air page: view only, and only what the program has on air. */
  @Post('public-output-token')
  @Public()
  publicOutputToken(@Body() body: Record<string, unknown>) {
    return this.webrtc.createPublicOutputToken(body.programId);
  }
}
