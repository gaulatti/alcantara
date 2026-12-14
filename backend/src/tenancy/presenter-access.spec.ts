import type { PompeiiService } from '../auth/pompeii.service';
import type { PrismaService } from '../prisma.service';
import { PresenterAccess } from './presenter-access';
import { forTeam } from './scoped-prisma';

jest.mock('./scoped-prisma', () => ({ forTeam: jest.fn() }));

const mockedForTeam = forTeam as jest.Mock;

function access(teamId: number) {
  const prisma = { presenter: {} } as unknown as PrismaService;
  const pompeii = { teamId } as unknown as PompeiiService;
  return { prisma, access: new PresenterAccess(prisma, pompeii) };
}

describe('PresenterAccess', () => {
  beforeEach(() => mockedForTeam.mockReset());

  it("confines presenter rows to the station's team on the scoped client", () => {
    const scoped = { presenter: {} };
    mockedForTeam.mockReturnValue(scoped);
    const { prisma, access: presenters } = access(12);
    expect(presenters.db()).toBe(scoped);
    expect(mockedForTeam).toHaveBeenCalledWith(prisma, 12);
  });

  it('reads every row on the unscoped client when no station team is configured', () => {
    const { prisma, access: presenters } = access(0);
    expect(presenters.db()).toBe(prisma);
    expect(mockedForTeam).not.toHaveBeenCalled();
  });
});

describe('PresenterAccess decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('records Object for the constructor types when PrismaService and PompeiiService are unresolved', () => {
    let paramTypes: unknown;
    try {
      jest.isolateModules(() => {
        jest.doMock('../prisma.service', () => ({}));
        jest.doMock('../auth/pompeii.service', () => ({}));
        const isolated = jest.requireActual<{
          PresenterAccess: typeof PresenterAccess;
        }>('./presenter-access');
        paramTypes = Reflect.getMetadata(
          'design:paramtypes',
          isolated.PresenterAccess,
        );
      });
    } finally {
      jest.dontMock('../prisma.service');
      jest.dontMock('../auth/pompeii.service');
    }
    expect(paramTypes).toEqual([Object, Object]);
  });
});
