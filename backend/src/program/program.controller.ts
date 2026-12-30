import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Post,
  Body,
  Req,
  Sse,
  Param,
  Delete,
  Put,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { ModuleRef } from '@nestjs/core';
import { ProgramService } from './program.service';
import { FlightService } from './flight.service';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { Public } from '../auth/public.decorator';
import { RequirePermission } from '../auth/require-permission.decorator';
import { callerTeam, type TeamRequest } from '../tenancy/caller-team';
import {
  ProgramTemplateService,
  type ProgramTemplateRegistration,
} from './program-template.service';
import { RendererWrite } from '../renderer-keys/renderer-write.guard';

/** The routes module binds this to its guest-on-air service; named here so this file does not import it. */
export const GUESTS_ON_AIR = 'GUESTS_ON_AIR';
interface GuestsOnAir {
  get(programId: string): Promise<{
    guests: Array<{ slot: number; builtIn: boolean }>;
    featured: number | null;
  }>;
  set(programId: string, slot: number, body: unknown): Promise<unknown>;
  feature(programId: string, slot: number, body: unknown): Promise<unknown>;
}

@Controller('program')
@RequirePermission(ALCANTARA_PERMISSIONS.program.read)
export class ProgramController {
  constructor(
    private readonly programService: ProgramService,
    private readonly flightService: FlightService,
    private readonly programTemplateService: ProgramTemplateService,
    private readonly moduleRef?: ModuleRef,
  ) {}

  /** The guests "Put on air" has on Program now, and the one featured; none when calls are not in this process. */
  private async guestsOnAir(programId: string) {
    try {
      const calls = this.moduleRef?.get<GuestsOnAir>(GUESTS_ON_AIR, {
        strict: false,
      });
      const state = await calls?.get(programId);
      const slots = (state?.guests ?? [])
        .filter((guest) => guest.builtIn)
        .map((guest) => guest.slot);
      return { slots, featured: state?.featured ?? null };
    } catch {
      return { slots: [], featured: null };
    }
  }

  /**
   * The operator took another scene while guests were on air: the same guests go into the new scene, so who is on
   * does not have to be rebuilt at every cut. A scene that carries guests of its own is left as it is, and a guest
   * who cannot go on (gone, not sending) is left out: the take itself already happened.
   */
  private async carryGuests(
    programId: string,
    carried: { slots: number[]; featured: number | null },
  ): Promise<void> {
    if (!carried.slots.length) return;
    try {
      const calls = this.moduleRef?.get<GuestsOnAir>(GUESTS_ON_AIR, {
        strict: false,
      });
      if (!calls || (await calls.get(programId)).guests.length) return;
      for (const slot of carried.slots)
        await calls.set(programId, slot, { onAir: true }).catch(() => null);
      if (carried.featured !== null && carried.slots.length > 1)
        await calls
          .feature(programId, carried.featured, { featured: true })
          .catch(() => null);
    } catch {
      // The take stands; the guests can be put on again by hand.
    }
  }

  @Get()
  async listPrograms() {
    return this.programService.listPrograms();
  }

  @Post('template/inspect')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async inspectTemplate(@Body() data: { templateUrl?: string }) {
    if (typeof data?.templateUrl !== 'string' || !data.templateUrl.trim()) {
      throw new BadRequestException('templateUrl is required');
    }
    return this.programTemplateService.inspect(data.templateUrl);
  }

  @Post()
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async createProgram(
    @Body()
    data: {
      programId: string;
      type?: string;
      templateUrl?: string | null;
    },
    // gaulatti/alcantara#336: the Program row takes the caller's team, as the guard resolved it.
    @Req() request?: { user?: { authorization?: { teamId?: number } } },
  ) {
    this.rejectRadioTemplate(data.type, data.templateUrl);
    const template = await this.resolveTemplateRegistration(data.templateUrl);
    return this.programService.createProgram(
      data.programId,
      data.type,
      template,
      request?.user?.authorization?.teamId,
    );
  }

  @Put(':programId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async renameProgram(
    @Param('programId') programId: string,
    @Body()
    data: {
      nextProgramId: string;
      type?: string;
      templateUrl?: string | null;
    },
  ) {
    this.rejectRadioTemplate(data.type, data.templateUrl);
    const template = await this.resolveTemplateRegistration(data.templateUrl);
    return this.programService.renameProgram(
      programId,
      data.nextProgramId,
      data.type,
      template,
    );
  }

  @Delete(':programId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async deleteProgram(@Param('programId') programId: string) {
    return this.programService.deleteProgram(programId);
  }

  @Get('broadcast-settings')
  @Public()
  async getBroadcastSettings() {
    return this.programService.getBroadcastSettings();
  }

  @Put('broadcast-settings')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async updateBroadcastSettings(
    @Body()
    data: {
      enabled?: boolean;
      startTime?: string | null;
      mixerChannels?: unknown;
      mainMasterVolume?: number;
      songMasterVolume?: number;
      instantMasterVolume?: number;
      streamMasterVolume?: number;
      sceneInstantMasterVolume?: number;
      songMuted?: boolean;
      instantMuted?: boolean;
      streamMuted?: boolean;
      sceneInstantMuted?: boolean;
      songSolo?: boolean;
      instantSolo?: boolean;
      streamSolo?: boolean;
      sceneInstantSolo?: boolean;
    },
    @Req() request: TeamRequest,
  ) {
    return this.programService.updateBroadcastSettings(
      data,
      callerTeam(request),
    );
  }

  @Get(':programId/state')
  @Public()
  async getStateById(@Param('programId') programId: string) {
    return this.programService.getPublicState(programId);
  }

  /**
   * The program's whole state, for the signed-in console: what the public route returns today, behind sign-in. The
   * console reads this one; the public route is the renderer's.
   */
  @Get(':programId/control/state')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  async getControlStateById(@Param('programId') programId: string) {
    return this.programService.getState(programId);
  }

  @Get(':programId/audio-bus')
  @Public()
  async getProgramAudioBusById(@Param('programId') programId: string) {
    return this.programService.getPublicProgramAudioBus(programId);
  }

  /** The program's whole audio bus (rotation, queue, mixer) for the signed-in console. */
  @Get(':programId/control/audio-bus')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  async getControlAudioBusById(@Param('programId') programId: string) {
    return this.programService.getProgramAudioBus(programId);
  }

  @Get(':programId/audio-meter')
  @Public()
  async getProgramAudioMeterById(@Param('programId') programId: string) {
    return this.programService.getProgramAudioMeter(programId);
  }

  @Post(':programId/audio-meter')
  @RendererWrite('audio_meter')
  async updateProgramAudioMeterById(
    @Param('programId') programId: string,
    @Body()
    data: {
      song?: unknown;
      instants?: unknown;
      sceneInstant?: unknown;
      stream?: unknown;
      main?: unknown;
    },
  ) {
    return this.programService.updateProgramAudioMeter(data, programId);
  }

  @Get(':programId/scene-instant')
  @Public()
  async getProgramSceneInstantById(@Param('programId') programId: string) {
    return this.programService.getProgramSceneInstantPlayback(programId);
  }

  @Post(':programId/scene-instant/take')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async takeProgramSceneInstantById(
    @Param('programId') programId: string,
    @Body()
    data?: {
      sceneId?: number | null;
      instantId?: number | null;
      mediaAssetId?: string | null;
    },
  ) {
    const sceneId =
      typeof data?.sceneId === 'number' && Number.isFinite(data.sceneId)
        ? data.sceneId
        : null;
    const instantId =
      typeof data?.instantId === 'number' && Number.isFinite(data.instantId)
        ? data.instantId
        : null;
    const mediaAssetId =
      typeof data?.mediaAssetId === 'string' && data.mediaAssetId.trim()
        ? data.mediaAssetId.trim()
        : null;
    return this.programService.takeProgramSceneInstant(
      sceneId,
      programId,
      instantId,
      mediaAssetId,
    );
  }

  @Post(':programId/scene-instant/stop')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async stopProgramSceneInstantById(@Param('programId') programId: string) {
    return this.programService.stopProgramSceneInstant(programId);
  }

  /** The instants fired lately, for the guests' return router. */
  @Get(':programId/instant-playback')
  @Public()
  getRecentInstantsById(@Param('programId') programId: string) {
    return this.programService.getRecentInstants(programId);
  }

  @Get(':programId/song-playback')
  @Public()
  async getProgramSongPlaybackById(@Param('programId') programId: string) {
    return this.programService.getProgramSongPlayback(programId);
  }

  @Post(':programId/song-queue')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async enqueueProgramSongById(
    @Param('programId') programId: string,
    @Body() data: { itemId?: string },
  ) {
    return this.programService.enqueueProgramSong(
      programId,
      typeof data?.itemId === 'string' ? data.itemId : '',
    );
  }

  @Put(':programId/song-queue')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async reorderProgramSongQueueById(
    @Param('programId') programId: string,
    @Body() data: { entryIds?: string[] },
  ) {
    return this.programService.reorderProgramSongQueue(
      programId,
      Array.isArray(data?.entryIds) ? data.entryIds : [],
    );
  }

  @Delete(':programId/song-queue/:entryId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async removeQueuedProgramSongById(
    @Param('programId') programId: string,
    @Param('entryId') entryId: string,
  ) {
    return this.programService.removeQueuedProgramSong(programId, entryId);
  }

  @Get('audio-proxy')
  @Public()
  async proxyAudio(@Query('url') url: string): Promise<StreamableFile> {
    const proxied = await this.programService.proxyAudio(url);
    // Only the type and length of the remote file are passed on; no other
    // upstream header reaches the client.
    return new StreamableFile(proxied.buffer, {
      type: proxied.contentType,
      length: proxied.buffer.byteLength,
      disposition: 'inline',
    });
  }

  /** gaulatti/alcantara#335: a program's public station marks (no team, no internal fields). */
  @Get(':programId/branding')
  @Public()
  async getBranding(@Param('programId') programId: string) {
    return this.programService.getBranding(programId);
  }

  /** gaulatti/alcantara#335: write a program's station marks, gated by program.manage. */
  @Put(':programId/branding')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async putBranding(
    @Param('programId') programId: string,
    // `object`, not Record<string, unknown>: the latter emits a runtime type check in the decorator
    // metadata that the coverage gate counts as two uncovered branches. parseBrandingInput validates it.
    @Body() data: object,
  ) {
    return this.programService.putBranding(programId, data);
  }

  @Get('state')
  @Public()
  async getState() {
    return this.programService.getState();
  }

  @Post(':programId/scenes')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async addSceneToProgram(
    @Param('programId') programId: string,
    @Body() data: { sceneId: number },
  ) {
    return this.programService.addSceneToProgram(data.sceneId, programId);
  }

  @Delete(':programId/scenes/:sceneId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async removeSceneFromProgram(
    @Param('programId') programId: string,
    @Param('sceneId') sceneId: string,
  ) {
    return this.programService.removeSceneFromProgram(
      Number(sceneId),
      programId,
    );
  }

  @Get(':programId/media-groups')
  @Public()
  async listProgramMediaGroups(@Param('programId') programId: string) {
    return this.programService.listProgramMediaGroups(programId);
  }

  @Post(':programId/media-groups')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async addMediaGroupToProgram(
    @Param('programId') programId: string,
    @Body() data: { mediaGroupId: number },
  ) {
    return this.programService.addMediaGroupToProgram(
      data.mediaGroupId,
      programId,
    );
  }

  @Delete(':programId/media-groups/:mediaGroupId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async removeMediaGroupFromProgram(
    @Param('programId') programId: string,
    @Param('mediaGroupId') mediaGroupId: string,
  ) {
    return this.programService.removeMediaGroupFromProgram(
      Number(mediaGroupId),
      programId,
    );
  }

  @Get(':programId/stingers')
  @Public()
  async listProgramStingers(@Param('programId') programId: string) {
    return this.programService.listProgramStingers(programId);
  }

  @Post(':programId/stingers')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async addStingerToProgram(
    @Param('programId') programId: string,
    @Body() data: { stingerId: number },
  ) {
    return this.programService.addStingerToProgram(data.stingerId, programId);
  }

  @Delete(':programId/stingers/:stingerId')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async removeStingerFromProgram(
    @Param('programId') programId: string,
    @Param('stingerId') stingerId: string,
  ) {
    return this.programService.removeStingerFromProgram(
      Number(stingerId),
      programId,
    );
  }

  @Post(':programId/activate')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async activateSceneById(
    @Param('programId') programId: string,
    @Body() data: { sceneId: number; transitionId?: string | null },
  ) {
    const carried = await this.guestsOnAir(programId);
    const result = await this.programService.activateScene(
      data.sceneId,
      programId,
      data.transitionId,
    );
    await this.carryGuests(programId, carried);
    return result;
  }

  @Post(':programId/countdown/complete')
  @RendererWrite('countdown_complete')
  async completeSceneCountdownById(@Param('programId') programId: string) {
    return this.programService.completeSceneCountdown(programId);
  }

  @Get(':programId/stage')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  async getStagedSceneById(@Param('programId') programId: string) {
    return this.programService.getStagedScene(programId);
  }

  @Post(':programId/stage')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async stageSceneById(
    @Param('programId') programId: string,
    @Body() data: { sceneId?: number | null },
  ) {
    const nextSceneId =
      typeof data?.sceneId === 'number' && Number.isFinite(data.sceneId)
        ? data.sceneId
        : null;
    return this.programService.stageScene(nextSceneId, programId);
  }

  @Put(':programId/fade-to-black')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async setFadeToBlackById(
    @Param('programId') programId: string,
    @Body() data: { active?: boolean },
  ) {
    return this.programService.setFadeToBlack(data?.active === true, programId);
  }

  @Post(':programId/off-air')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async takeProgramOffAirById(@Param('programId') programId: string) {
    return this.programService.takeProgramOffAir(programId);
  }

  @Post(':programId/song/off-air')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async takeProgramSongOffAirById(@Param('programId') programId: string) {
    return this.programService.takeProgramSongOffAir(programId);
  }

  @Post(':programId/reload')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async reloadProgramById(@Param('programId') programId: string) {
    return this.programService.requestProgramReload(programId);
  }

  @Put(':programId/audio-bus')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async updateProgramAudioBusById(
    @Param('programId') programId: string,
    @Body()
    data: {
      songSequence?: unknown;
      mixerSettings?: unknown;
      sequenceVersion?: unknown;
    },
  ) {
    await this.programService.refuseOperatorStartWhileEngineUnavailable(
      data,
      programId,
    );
    return this.programService.updateProgramAudioBus(
      data,
      programId,
      'console',
    );
  }

  @Post('activate')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async activateScene(
    @Body() data: { sceneId: number; transitionId?: string | null },
  ) {
    return this.programService.activateScene(
      data.sceneId,
      undefined,
      data.transitionId,
    );
  }

  @Post('off-air')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async takeProgramOffAir() {
    return this.programService.takeProgramOffAir();
  }

  @Post('song/off-air')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async takeProgramSongOffAir() {
    return this.programService.takeProgramSongOffAir();
  }

  @Post('reload')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  async reloadProgram() {
    return this.programService.requestProgramReload();
  }

  @Get(':programId/flight')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.read)
  async listFlightSequencesById(@Param('programId') programId: string) {
    return this.flightService.listFlightSequences(programId);
  }

  @Post(':programId/flight')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async createFlightSequenceById(
    @Param('programId') programId: string,
    @Body()
    data: {
      name: string;
      items?: unknown;
      loop?: boolean;
      scheduledAt?: string | null;
    },
  ) {
    return this.flightService.createFlightSequence(programId, data);
  }

  @Put(':programId/flight/:sequenceId')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async updateFlightSequenceById(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
    @Body()
    data: {
      name?: string;
      items?: unknown;
      loop?: boolean;
      scheduledAt?: string | null;
      revision?: number;
    },
  ) {
    return this.flightService.updateFlightSequence(
      programId,
      Number(sequenceId),
      data,
    );
  }

  @Post(':programId/flight/:sequenceId/generate')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async generateTaggedLog(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
    @Body() data: { revision?: number; rules?: unknown },
  ) {
    return this.flightService.generateTaggedLog(
      programId,
      Number(sequenceId),
      data,
    );
  }

  @Post(':programId/flight/:sequenceId/fill')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async fillRundown(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
    @Body() data: { revision?: number; rules?: unknown; items?: unknown },
  ) {
    return this.flightService.fillRundown(programId, Number(sequenceId), data);
  }

  @Get(':programId/flight/:sequenceId/preflight')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.read)
  async preflightFlightSequenceById(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
  ) {
    return this.flightService.preflightFlightSequence(
      programId,
      Number(sequenceId),
    );
  }

  @Post(':programId/flight/:sequenceId/publish')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async publishFlightSequenceById(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
    @Body() data: { revision: number },
  ) {
    return this.flightService.publishFlightSequence(
      programId,
      Number(sequenceId),
      data.revision,
    );
  }

  @Delete(':programId/flight/:sequenceId')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.manage)
  async deleteFlightSequenceById(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
  ) {
    return this.flightService.deleteFlightSequence(
      programId,
      Number(sequenceId),
    );
  }

  @Post(':programId/flight/:sequenceId/activate')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async activateFlightSequenceById(
    @Param('programId') programId: string,
    @Param('sequenceId') sequenceId: string,
  ) {
    return this.flightService.activateFlightSequence(
      programId,
      Number(sequenceId),
    );
  }

  @Post(':programId/flight/deactivate')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async deactivateFlightSequenceById(@Param('programId') programId: string) {
    return this.flightService.deactivateFlightSequence(programId);
  }

  @Post(':programId/flight/start')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async startFlightById(@Param('programId') programId: string) {
    return this.flightService.start(programId);
  }

  @Post(':programId/flight/stop')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async stopFlightById(@Param('programId') programId: string) {
    return this.flightService.stop(programId);
  }

  @Post(':programId/flight/go')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async goFlightById(@Param('programId') programId: string) {
    return this.flightService.go(programId);
  }

  @Post(':programId/flight/play-from')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async playFromFlightById(
    @Param('programId') programId: string,
    @Body() body: { itemId?: unknown },
  ) {
    return this.flightService.playFrom(
      programId,
      typeof body?.itemId === 'string' ? body.itemId : '',
    );
  }

  @Post(':programId/flight/reset')
  @RequirePermission(ALCANTARA_PERMISSIONS.flight.operate)
  async resetFlightById(@Param('programId') programId: string) {
    return this.flightService.reset(programId);
  }

  @Sse(':programId/events')
  @Public()
  @Header('X-Accel-Buffering', 'no')
  eventsById(
    @Param('programId') programId: string,
  ): Observable<{ data: string }> {
    return this.programService.getEventStream(programId);
  }

  /** The program's whole event stream, for the signed-in console. It sends a heartbeat, so a dead stream is noticed. */
  @Sse(':programId/control/events')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  @Header('X-Accel-Buffering', 'no')
  controlEventsById(
    @Param('programId') programId: string,
  ): Observable<{ data: string }> {
    return this.programService.getEventStream(programId, 'control');
  }

  @Sse('events')
  @Public()
  @Header('X-Accel-Buffering', 'no')
  events(): Observable<{ data: string }> {
    return this.programService.getEventStream();
  }

  private async resolveTemplateRegistration(
    templateUrl: string | null | undefined,
  ): Promise<ProgramTemplateRegistration | null | undefined> {
    if (templateUrl === undefined) return undefined;
    if (templateUrl === null || !templateUrl.trim()) return null;
    return this.programTemplateService.inspect(templateUrl);
  }

  private rejectRadioTemplate(
    type: string | undefined,
    templateUrl: string | null | undefined,
  ): void {
    if (type === 'radio' && templateUrl?.trim()) {
      throw new BadRequestException(
        'Radio programs do not support visual templates',
      );
    }
  }
}
