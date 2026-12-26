import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';
import { GuestOnAirService } from './guest-on-air.service';

/** A guest's "Put on air" and "Take off air", program-scoped like `stage` and `activate`. */
@Controller('program')
export class GuestOnAirController {
  constructor(private readonly guests: GuestOnAirService) {}

  @Get(':programId/guest-on-air')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.read)
  getGuestOnAir(@Param('programId') programId: string) {
    return this.guests.get(programId);
  }

  @Put(':programId/guest-on-air/:slot')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  setGuestOnAir(
    @Param('programId') programId: string,
    @Param('slot') slot: string,
    @Body() body: unknown,
  ) {
    return this.guests.set(programId, slot, body);
  }

  @Put(':programId/guest-on-air/:slot/featured')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  setGuestFeatured(
    @Param('programId') programId: string,
    @Param('slot') slot: string,
    @Body() body: unknown,
  ) {
    return this.guests.feature(programId, slot, body);
  }

  @Put(':programId/guest-on-air/:slot/screen')
  @RequirePermission(ALCANTARA_PERMISSIONS.program.operate)
  setGuestScreen(
    @Param('programId') programId: string,
    @Param('slot') slot: string,
    @Body() body: unknown,
  ) {
    return this.guests.setScreen(programId, slot, body);
  }
}
