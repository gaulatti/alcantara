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
}
