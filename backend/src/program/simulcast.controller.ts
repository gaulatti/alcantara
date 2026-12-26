import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { Public } from '../auth/public.decorator';
import { RequirePermission } from '../auth/require-permission.decorator';
import { RendererWrite } from '../renderer-keys/renderer-write.guard';
import { SimulcastService } from './simulcast.service';

/** A television program attached to a radio: the operator's setting, and what the on-air page reads and plays. */
@Controller('program')
@RequirePermission(ALCANTARA_PERMISSIONS.program.read)
export class SimulcastController {
  constructor(private readonly simulcast: SimulcastService) {}

  @Get(':programId/simulcast')
  async get(@Param('programId') programId: string) {
    return { programId, simulcast: await this.simulcast.get(programId) };
  }

  /** `{ enabled, radioProgramId, recipeId }`. Turning it on cues the song the radio has on at once. */
  @Put(':programId/simulcast')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async put(@Param('programId') programId: string, @Body() data: object) {
    return { programId, simulcast: await this.simulcast.put(programId, data) };
  }

  /** For the on-air page, public as the program's state is: the radio it carries and the song that radio has on. */
  @Get(':programId/simulcast/live')
  @Public()
  live(@Param('programId') programId: string) {
    return this.simulcast.live(programId);
  }

  /** A short-lived grant of the radio's audio, for the program's renderer key or a signed-in operator. */
  @Post(':programId/simulcast/audio')
  @Header('Cache-Control', 'no-store')
  @RendererWrite('simulcast_audio')
  audio(
    @Param('programId') programId: string,
    @Query('burst') burst?: string,
  ) {
    return this.simulcast.audio(programId, burst === '1');
  }
}
