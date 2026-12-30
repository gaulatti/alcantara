import { Body, Controller, Get, Param, Patch, Post, Put } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { RoutesService } from './routes.service';

/**
 * A program's per-source Preview and Program routes (gaulatti/alcantara#899). Program-scoped like `stage` and
 * `activate`: the program-team interceptor checks the caller's team on every `:programId`.
 */
@Controller('program')
export class RoutesController {
  constructor(private readonly routes: RoutesService) {}

  @Get(':programId/routes')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  getRoutes(@Param('programId') programId: string) {
    return this.routes.get(programId);
  }

  @Post(':programId/routes/take')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  takeRoutes(@Param('programId') programId: string, @Body() body: unknown) {
    return this.routes.take(programId, body);
  }

  @Patch(':programId/routes/:sourceKey')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  updateRoute(
    @Param('programId') programId: string,
    @Param('sourceKey') sourceKey: string,
    @Body() body: unknown,
  ) {
    return this.routes.update(programId, sourceKey, body);
  }

  /** A guest's sound on Program, on or off: the picture and the other callers' returns stay as they are. */
  @Put(':programId/guests/:slot/program-audio')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  setGuestProgramAudio(
    @Param('programId') programId: string,
    @Param('slot') slot: string,
    @Body() body: unknown,
  ) {
    return this.routes.setGuestProgramAudio(programId, slot, body);
  }
}
