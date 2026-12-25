import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { MediaChainService } from './media-chain.service';

/**
 * alcantara#946-2: a program's media chain. Reads need program.read; a write needs program.manage and replaces the
 * whole chain. A read returns references to Secrets Manager, never a key.
 */
@Controller('program')
@RequirePermission(ALCANTARA_PERMISSIONS.program.read)
export class MediaChainController {
  constructor(private readonly mediaChain: MediaChainService) {}

  @Get(':programId/media-chain')
  async getMediaChain(@Param('programId') programId: string) {
    return { programId, mediaChain: await this.mediaChain.get(programId) };
  }

  @Put(':programId/media-chain')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async putMediaChain(
    @Param('programId') programId: string,
    // `object`, as the branding route: parseMediaChainInput validates the body.
    @Body() data: object,
  ) {
    return {
      programId,
      mediaChain: await this.mediaChain.put(programId, data),
    };
  }

  @Get(':programId/broadcast')
  async getBroadcast(@Param('programId') programId: string) {
    return { programId, enabled: await this.mediaChain.getBroadcast(programId) };
  }

  /** The program's opt-in to broadcasting: `{ enabled: boolean }`. Turning it on starts the chain on the next pass. */
  @Put(':programId/broadcast')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async putBroadcast(
    @Param('programId') programId: string,
    @Body() data: object,
  ) {
    return {
      programId,
      enabled: await this.mediaChain.setBroadcast(programId, data),
    };
  }

  @Get(':programId/slate')
  async getSlate(@Param('programId') programId: string) {
    return { programId, slate: await this.mediaChain.getSlate(programId) };
  }

  /** The program's no-source slate: `{ title, subtitle, location, timezone, tone }`. Applied on the next pass. */
  @Put(':programId/slate')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.manage)
  async putSlate(@Param('programId') programId: string, @Body() data: object) {
    return { programId, slate: await this.mediaChain.setSlate(programId, data) };
  }
}
