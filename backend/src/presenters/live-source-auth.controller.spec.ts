import {
  BadRequestException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { LiveSourceAuthAuditService } from './live-source-auth-audit.service';
import { LiveSourceAuthController } from './live-source-auth.controller';
import { PresenterAuthService } from './presenter-auth.service';
import { hashPresenterPassword } from './presenter-password';

// gaulatti/alcantara#925: test values only. The service credential below is a test value.
const SENTINEL = 'sentinel-presenter-password-0005';
const SERVICE_TOKEN = 'test-live-source-service-token-0001';

function setup(
  credential: string | undefined,
  presenter: unknown = null,
  auditFails = false,
) {
  const prisma = {
    presenter: {
      findUnique: jest.fn().mockResolvedValue(presenter),
    },
    radioDaypartGrid: { findMany: jest.fn().mockResolvedValue([]) },
    liveSourceAuthAudit: {
      create: auditFails
        ? jest.fn().mockRejectedValue(new Error('down'))
        : jest.fn().mockResolvedValue({}),
    },
  };
  const config = {
    get: jest.fn((key: string) =>
      key === 'LIVE_SOURCE_AUTH_CREDENTIAL' ? credential : undefined,
    ),
  };
  const auth = new PresenterAuthService(
    prisma as never,
    new LiveSourceAuthAuditService(prisma as never),
    { db: () => prisma } as never,
  );
  const controller = new LiveSourceAuthController(
    config as unknown as ConfigService,
    auth,
  );
  return { controller, prisma, config };
}

const bearer = (token: string) => `Bearer ${token}`;
const body = { user: 'ada', password: SENTINEL };

async function expectRedacted(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(String((error as Error).message)).not.toContain(SENTINEL);
  return error;
}

describe('POST /radio/live-source/auth', () => {
  it('is public to the session guard and is answered with 200 by default', () => {
    const authorize = Object.getOwnPropertyDescriptor(
      LiveSourceAuthController.prototype,
      'authorize',
    )?.value as LiveSourceAuthController['authorize'];
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, authorize)).toBe(true);
    expect(Reflect.getMetadata('__httpCode__', authorize)).toBe(200);
  });

  it('answers 503 and never allows when the credential is unset or blank', async () => {
    for (const credential of [undefined, '', '   ']) {
      const { controller, prisma } = setup(credential);
      const error = await expectRedacted(
        controller.authorize(bearer(SERVICE_TOKEN), body),
      );
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(prisma.presenter.findUnique).not.toHaveBeenCalled();
    }
  });

  it('answers 401 for a missing, malformed or wrong credential, before any presenter lookup', async () => {
    const { controller, prisma } = setup(SERVICE_TOKEN);
    for (const header of [
      undefined,
      '',
      SERVICE_TOKEN,
      'Basic abc',
      bearer('wrong-token-value'),
      bearer(`${SERVICE_TOKEN}x`),
    ]) {
      const error = await expectRedacted(controller.authorize(header, body));
      expect(error).toBeInstanceOf(UnauthorizedException);
    }
    expect(prisma.presenter.findUnique).not.toHaveBeenCalled();
    expect(prisma.liveSourceAuthAudit.create).not.toHaveBeenCalled();
  });

  it('answers {allowed:true, displayName} for a valid presenter in window, with the credential checked', async () => {
    const presenter = {
      id: 4,
      name: 'Ada Presenter',
      active: true,
      anyTime: true,
      passwordHash: await hashPresenterPassword(SENTINEL),
      windows: [],
    };
    const { controller, prisma } = setup(SERVICE_TOKEN, presenter);
    const result = await controller.authorize(bearer(SERVICE_TOKEN), body);
    expect(result).toEqual({
      allowed: true,
      displayName: 'Ada Presenter',
    });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledTimes(1);
  });

  it('answers {allowed:false} with no reason for a wrong password, and audits it once', async () => {
    const presenter = {
      id: 4,
      name: 'Ada Presenter',
      active: true,
      anyTime: true,
      passwordHash: await hashPresenterPassword('another-presenter-password'),
      windows: [],
    };
    const { controller, prisma } = setup(SERVICE_TOKEN, presenter);
    const result = await controller.authorize(bearer(SERVICE_TOKEN), body);
    expect(result).toEqual({ allowed: false });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledTimes(1);
  });

  it('keeps every denial response redacted for unknown, inactive and out-of-window presenters', async () => {
    const cases = [
      null,
      {
        id: 4,
        name: 'Ada Presenter',
        active: false,
        anyTime: true,
        passwordHash: await hashPresenterPassword(SENTINEL),
        windows: [],
      },
      {
        id: 4,
        name: 'Ada Presenter',
        active: true,
        anyTime: false,
        passwordHash: await hashPresenterPassword(SENTINEL),
        windows: [],
      },
    ];
    for (const presenter of cases) {
      const { controller, prisma } = setup(SERVICE_TOKEN, presenter);
      const result = await controller.authorize(bearer(SERVICE_TOKEN), body);
      expect(result).toEqual({ allowed: false });
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
      expect(prisma.liveSourceAuthAudit.create).toHaveBeenCalledTimes(1);
    }
  });

  it('answers 503 and no allow when the audit row cannot be written', async () => {
    const presenter = {
      id: 4,
      name: 'Ada Presenter',
      active: true,
      anyTime: true,
      passwordHash: await hashPresenterPassword(SENTINEL),
      windows: [],
    };
    const { controller } = setup(SERVICE_TOKEN, presenter, true);
    const error = await expectRedacted(
      controller.authorize(bearer(SERVICE_TOKEN), body),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers a redacted 503 when presenter lookup fails', async () => {
    const { controller, prisma } = setup(SERVICE_TOKEN);
    prisma.presenter.findUnique.mockRejectedValueOnce(
      new Error(`lookup failed: ${SENTINEL}`),
    );
    const error = await expectRedacted(
      controller.authorize(bearer(SERVICE_TOKEN), body),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.liveSourceAuthAudit.create).not.toHaveBeenCalled();
  });

  it('answers a redacted 503 when grid lookup fails', async () => {
    const presenter = {
      id: 4,
      name: 'Ada Presenter',
      active: true,
      anyTime: false,
      passwordHash: await hashPresenterPassword(SENTINEL),
      windows: [
        {
          programStateId: 7,
          dayOfWeek: 1,
          startMinute: 600,
          endMinute: 660,
        },
      ],
    };
    const { controller, prisma } = setup(SERVICE_TOKEN, presenter);
    prisma.radioDaypartGrid.findMany.mockRejectedValueOnce(
      new Error(`grid lookup failed: ${SENTINEL}`),
    );
    const error = await expectRedacted(
      controller.authorize(bearer(SERVICE_TOKEN), body),
    );
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.liveSourceAuthAudit.create).not.toHaveBeenCalled();
  });

  it('answers 400 for a malformed body and names only the field, never the input', async () => {
    const { controller, prisma } = setup(SERVICE_TOKEN);
    const bad: unknown[] = [
      null,
      ['ada'],
      { user: '', password: SENTINEL },
      { user: 'ada' },
      { user: 'ada', password: '' },
      { user: 42, password: SENTINEL },
      { user: 'x'.repeat(300), password: SENTINEL },
    ];
    for (const input of bad) {
      const error = await controller
        .authorize(bearer(SERVICE_TOKEN), input)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify(error)).not.toContain(SENTINEL);
      expect((error as Error).message).not.toContain(SENTINEL);
    }
    expect(prisma.presenter.findUnique).not.toHaveBeenCalled();
  });
});

describe('LiveSourceAuthController decorator metadata', () => {
  type ControllerModule = {
    LiveSourceAuthController: typeof LiveSourceAuthController;
  };

  afterEach(() => jest.resetModules());

  it('records Object for the constructor types when ConfigService and PresenterAuthService are unresolved', () => {
    let paramTypes: unknown;
    jest.isolateModules(() => {
      jest.doMock('@nestjs/config', () => ({}));
      jest.doMock('./presenter-auth.service', () => ({}));
      const isolated = jest.requireActual<ControllerModule>(
        './live-source-auth.controller',
      );
      paramTypes = Reflect.getMetadata(
        'design:paramtypes',
        isolated.LiveSourceAuthController,
      );
    });
    expect(paramTypes).toEqual([Object, Object]);
  });

  it('records Object as the authorize return type when Promise is unavailable', () => {
    const realPromise = globalThis.Promise;
    const returnType = (): unknown => {
      const isolated = jest.requireActual<ControllerModule>(
        './live-source-auth.controller',
      );
      return Reflect.getMetadata(
        'design:returntype',
        isolated.LiveSourceAuthController.prototype,
        'authorize',
      );
    };
    let resolved: unknown;
    let unavailable: unknown;
    jest.isolateModules(() => {
      resolved = returnType();
    });
    jest.isolateModules(() => {
      // Load the collaborators first, so only the controller's decoration runs without Promise.
      jest.requireActual('@nestjs/common');
      jest.requireActual('@nestjs/config');
      jest.requireActual('../auth/public.decorator');
      jest.requireActual('./presenter-auth.service');
      (globalThis as { Promise?: unknown }).Promise = undefined;
      try {
        unavailable = returnType();
      } finally {
        globalThis.Promise = realPromise;
      }
    });
    expect(resolved).toBe(realPromise);
    expect(unavailable).toBe(Object);
  });
});
