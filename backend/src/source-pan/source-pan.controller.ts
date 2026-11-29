import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { SourcePanService } from './source-pan.service';

@Controller('program/:programId/pan')
export class SourcePanController {
  constructor(private readonly pans: SourcePanService) {}

  @Get()
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  list(@Param('programId') programId: string) {
    return this.pans.list(programId);
  }

  @Put(':sourceKey')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  set(
    @Param('programId') programId: string,
    @Param('sourceKey') sourceKey: string,
    @Body() body: { pan?: unknown },
  ) {
    return this.pans.set(programId, sourceKey, body?.pan);
  }
}
