import { ServiceUnavailableException } from '@nestjs/common';
import { LiveSourceAuthAuditService } from './live-source-auth-audit.service';
import { PresenterAuthService } from './presenter-auth.service';
import { hashPresenterPassword } from './presenter-password';

// gaulatti/alcantara#925: test values only; the sentinel must never reach an audit row or a result.
// scrypt is wrapped so a test can count the derivations a decision runs (the dummy verify is one).
jest.mock('node:crypto', () => {
  const actual =
    jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return { ...actual, scrypt: jest.fn(actual.scrypt) };
});
const scryptMock = jest.requireMock<typeof import('node:crypto')>('node:crypto')
  .scrypt as jest.Mock;
const SENTINEL = 'sentinel-presenter-password-0003';
const NOW_IN_ROME_MONDAY_1030 = new Date('2026-12-14T09:30:00Z');

async function expectRedacted(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(String((error as Error).message)).not.toContain(SENTINEL);
  return error;
}

async function setup(presenter: unknown, { auditFails = false } = {}) {
  const prisma = {
    presenter: { findUnique: jest.fn().mockResolvedValue(presenter) },
    radioDaypartGrid: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ programStateId: 7, timeZone: 'Europe/Rome' }]),
    },
    liveSourceAuthAudit: {
      create: auditFails
        ? jest.fn().mockRejectedValue(new Error('write failed'))
        : jest.fn().mockResolvedValue({}),
    },
  };
  const service = new PresenterAuthService(
    prisma as never,
    new LiveSourceAuthAuditService(prisma as never),
    { db: () => prisma } as never,
  );
  await new Promise((resolve) => setImmediate(resolve));
  return { service, prisma };
}

const activeWindow = {
  programStateId: 7,
  dayOfWeek: 1,
  startMinute: 600,
  endMinute: 660,
};

async function presenterRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    name: 'Ada Presenter',
    active: true,
    anyTime: false,
    passwordHash: await hashPresenterPassword(SENTINEL),
    windows: [activeWindow],
    ...overrides,
  };
}

describe('PresenterAuthService.decide', () => {
  it('uses the current time when no decision time is supplied', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    jest.setSystemTime(NOW_IN_ROME_MONDAY_1030);
    try {
      const { service } = await setup(await presenterRow());
      await expect(service.decide('ada', SENTINEL)).resolves.toEqual({
        allowed: true,
        displayName: 'Ada Presenter',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a window with an invalid grid time zone', async () => {
    const { service, prisma } = await setup(await presenterRow());
    prisma.radioDaypartGrid.findMany.mockResolvedValueOnce([
      { programStateId: 7, timeZone: 'Not/AZone' },
    ]);
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: false });
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'out_of_window', presenterId: 4 },
    });
  });

  it('allows a valid presenter in a window, with the display name, and audits once', async () => {
    const { service, prisma } = await setup(await presenterRow());
    await expect(
      service.decide('  Ada.Presenter ', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: true, displayName: 'Ada Presenter' });
    expect(prisma.presenter.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { login: 'ada.presenter' } }),
    );
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledTimes(1);
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'allowed', presenterId: 4 },
    });
  });

  it('allows any time for an anyTime presenter, with no window at all', async () => {
    const { service } = await setup(
      await presenterRow({ anyTime: true, windows: [] }),
    );
    await expect(
      service.decide('ada', SENTINEL, new Date('2030-01-01T00:00:00Z')),
    ).resolves.toEqual({
      allowed: true,
      displayName: 'Ada Presenter',
    });
  });

  it('refuses outside the window in the grid time zone, and a window ending at the boundary', async () => {
    const { service, prisma } = await setup(await presenterRow());
    // 10:30 Rome is inside 10:00 to 11:00; 11:00 Rome (10:00 UTC) is the excluded end.
    await expect(
      service.decide('ada', SENTINEL, new Date('2026-12-14T10:00:00Z')),
    ).resolves.toEqual({ allowed: false });
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenLastCalledWith({
      data: { outcome: 'out_of_window', presenterId: 4 },
    });
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({
      allowed: true,
      displayName: 'Ada Presenter',
    });
  });

  it('refuses a presenter with no window and no anyTime, without reading any grid', async () => {
    const { service, prisma } = await setup(
      await presenterRow({ windows: [] }),
    );
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: false });
    expect(prisma.radioDaypartGrid.findMany).not.toHaveBeenCalled();
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'out_of_window', presenterId: 4 },
    });
  });

  it('refuses a window whose program has no grid row (fail closed)', async () => {
    const { service, prisma } = await setup(await presenterRow());
    prisma.radioDaypartGrid.findMany.mockResolvedValueOnce([]);
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: false });
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'out_of_window', presenterId: 4 },
    });
  });

  it('refuses a wrong password with the wrong_password outcome and no display name', async () => {
    const { service, prisma } = await setup(await presenterRow());
    await expect(
      service.decide('ada', `${SENTINEL}-wrong`, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({
      allowed: false,
    });
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'wrong_password', presenterId: 4 },
    });
  });

  it('refuses an inactive presenter, even with the right password', async () => {
    const { service, prisma } = await setup(
      await presenterRow({ active: false }),
    );
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: false });
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'inactive', presenterId: 4 },
    });
  });

  it('refuses an unknown login with the same {allowed:false} and runs a dummy scrypt verify', async () => {
    const { service, prisma } = await setup(null);
    const before = scryptMock.mock.calls.length;
    await expect(
      service.decide('nobody', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({
      allowed: false,
    });
    // Exactly one scrypt derivation for the dummy verify, the same work a real verify does.
    expect(scryptMock.mock.calls.length - before).toBe(1);
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'unknown_user', presenterId: null },
    });
  });

  it('writes exactly one audit row per decision, with no password, hash or credential in it', async () => {
    const { service, prisma } = await setup(await presenterRow());
    await service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030);
    await service.decide('ada', `${SENTINEL}-x`, NOW_IN_ROME_MONDAY_1030);
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledTimes(2);
    expect(
      JSON.stringify(prisma.liveSourceAuthAudit.create.mock.calls),
    ).not.toContain(SENTINEL);
    expect(
      JSON.stringify(prisma.liveSourceAuthAudit.create.mock.calls),
    ).not.toMatch(/scrypt/);
  });

  it('fails closed: a failed audit write gives 503 and no allow, even for a valid login', async () => {
    const { service } = await setup(await presenterRow(), { auditFails: true });
    const error = await expectRedacted(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
  });

  it('fails closed when the presenter lookup itself fails, without allowing', async () => {
    const { service, prisma } = await setup(null);
    prisma.presenter.findUnique.mockRejectedValueOnce(new Error('db down'));
    const error = await expectRedacted(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).toBe(
      'Live-source authorization is unavailable.',
    );
    expect(prisma.liveSourceAuthAudit.create).not.toHaveBeenCalled();
  });

  it('returns 503 when the grid lookup fails, without auditing or allowing', async () => {
    const { service, prisma } = await setup(await presenterRow());
    prisma.radioDaypartGrid.findMany.mockRejectedValueOnce(
      new Error('db down'),
    );
    const error = await expectRedacted(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.liveSourceAuthAudit.create).not.toHaveBeenCalled();
  });
});

describe('PresenterAuthService tenancy', () => {
  it("looks a login up through the tenancy accessor, so another team's presenter is unknown", async () => {
    const { prisma } = await setup(await presenterRow());
    const scoped = { presenter: { findUnique: jest.fn() } };
    scoped.presenter.findUnique.mockResolvedValue(null);
    const service = new PresenterAuthService(
      prisma as never,
      new LiveSourceAuthAuditService(prisma as never),
      { db: () => scoped } as never,
    );
    await expect(
      service.decide('ada', SENTINEL, NOW_IN_ROME_MONDAY_1030),
    ).resolves.toEqual({ allowed: false });
    expect(scoped.presenter.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { login: 'ada' } }),
    );
    expect(prisma.presenter.findUnique).not.toHaveBeenCalled();
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledWith({
      data: { outcome: 'unknown_user', presenterId: null },
    });
  });
});

describe('PresenterAuthService decorator metadata', () => {
  it('records Object for unresolved constructor dependencies', () => {
    try {
      jest.isolateModules(() => {
        jest.doMock('../prisma.service', () => ({}));
        jest.doMock('./live-source-auth-audit.service', () => ({}));
        jest.doMock('../tenancy/presenter-access', () => ({}));
        const isolated = jest.requireActual<{
          PresenterAuthService: typeof PresenterAuthService;
        }>('./presenter-auth.service');
        expect(
          Reflect.getMetadata(
            'design:paramtypes',
            isolated.PresenterAuthService,
          ),
        ).toEqual([Object, Object, Object]);
      });
    } finally {
      jest.dontMock('../prisma.service');
      jest.dontMock('./live-source-auth-audit.service');
      jest.dontMock('../tenancy/presenter-access');
      jest.resetModules();
    }
  });
});
