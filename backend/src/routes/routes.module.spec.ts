import { ProgramModule } from '../program/program.module';
import { WebrtcModule } from '../webrtc/webrtc.module';
import { GuestOnAirController } from './guest-on-air.controller';
import { RoutesController } from './routes.controller';
import { RoutesModule } from './routes.module';
import { RoutesService } from './routes.service';
import { ReadinessTakeGate } from './readiness-take-gate';
import { TAKE_GATE } from './take-gate';
import { TakeGateModule } from './take-gate.module';

describe('RoutesModule (gaulatti/alcantara#899)', () => {
  it('binds the TAKE gate seam to readiness (#900) through the webrtc module', () => {
    expect(Reflect.getMetadata('imports', TakeGateModule)).toEqual([
      WebrtcModule,
    ]);
    expect(Reflect.getMetadata('providers', TakeGateModule)).toEqual(
      expect.arrayContaining([
        { provide: TAKE_GATE, useClass: ReadinessTakeGate },
      ]),
    );
    expect(Reflect.getMetadata('exports', TakeGateModule)).toEqual([TAKE_GATE]);
  });

  it('wires the routes API to the program, the call room and the gate', () => {
    expect(Reflect.getMetadata('imports', RoutesModule)).toEqual([
      TakeGateModule,
      ProgramModule,
      WebrtcModule,
    ]);
    expect(Reflect.getMetadata('controllers', RoutesModule)).toEqual([
      RoutesController,
      GuestOnAirController,
    ]);
    expect(Reflect.getMetadata('providers', RoutesModule)).toContain(
      RoutesService,
    );
    expect(Reflect.getMetadata('exports', RoutesModule)).toEqual([
      TakeGateModule,
      RoutesService,
    ]);
  });
});
