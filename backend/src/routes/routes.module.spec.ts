import { Test } from '@nestjs/testing';
import { ProgramModule } from '../program/program.module';
import { WebrtcModule } from '../webrtc/webrtc.module';
import { RoutesController } from './routes.controller';
import { RoutesModule } from './routes.module';
import { RoutesService } from './routes.service';
import { NoReadinessTakeGate, TAKE_GATE } from './take-gate';
import { TakeGateModule } from './take-gate.module';

describe('RoutesModule (gaulatti/alcantara#899)', () => {
  it('binds the TAKE gate seam to the no-readiness gate until #8 binds its own', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TakeGateModule],
    }).compile();
    expect(moduleRef.get(TAKE_GATE)).toBeInstanceOf(NoReadinessTakeGate);
    await moduleRef.close();
  });

  it('wires the routes API to the program, the call room and the gate', () => {
    expect(Reflect.getMetadata('imports', RoutesModule)).toEqual([
      TakeGateModule,
      ProgramModule,
      WebrtcModule,
    ]);
    expect(Reflect.getMetadata('controllers', RoutesModule)).toEqual([
      RoutesController,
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
