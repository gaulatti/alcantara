import { Test } from '@nestjs/testing';
import { RoutesModule } from './routes.module';
import { NoReadinessTakeGate, TAKE_GATE } from './take-gate';

describe('RoutesModule (gaulatti/alcantara#899)', () => {
  it('binds the TAKE gate seam to the no-readiness gate until #8 binds its own', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [RoutesModule],
    }).compile();
    expect(moduleRef.get(TAKE_GATE)).toBeInstanceOf(NoReadinessTakeGate);
    await moduleRef.close();
  });
});
