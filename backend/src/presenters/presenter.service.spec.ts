import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PresenterService } from './presenter.service';

// gaulatti/alcantara#925: a sentinel password. It must never appear in a result, an error or a stored
// row other than as a hash, and the tests below fail if it does.
const SENTINEL = 'sentinel-presenter-password-0004';
const SENTINEL_LOGIN = 'sentinel-login-value';

async function expectRedacted(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(String((error as Error).message)).not.toContain(SENTINEL);
  return error;
}

const createdAt = new Date('2026-12-01T00:00:00Z');
const updatedAt = new Date('2026-12-02T00:00:00Z');

function makePrisma() {
  const tx = {
    presenter: {
      create: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
    presenterWindow: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    ...tx,
    presenter: {
      ...tx.presenter,
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      delete: jest.fn().mockResolvedValue({}),
    },
    presenterWindow: tx.presenterWindow,
    radioDaypartGrid: {
      findMany: jest.fn().mockResolvedValue([{ programStateId: 7 }]),
    },
    $transaction: jest.fn((callback: (client: unknown) => unknown) =>
      Promise.resolve(callback(prisma)),
    ),
  };
  return prisma;
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    login: 'ada',
    name: 'Ada Presenter',
    teamId: 9,
    passwordHash: 'scrypt$c2FsdA==$aGFzaA==',
    active: true,
    anyTime: false,
    createdAt,
    updatedAt,
    windows: [
      { programStateId: 7, dayOfWeek: 1, startMinute: 600, endMinute: 660 },
    ],
    ...overrides,
  };
}

describe('PresenterService', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: PresenterService;

  beforeEach(() => {
    prisma = makePrisma();
    service = new PresenterService(prisma as never);
  });

  it('create stores a salted scrypt hash and returns passwordSet, never the password', async () => {
    prisma.presenter.create.mockImplementation(({ data }) => {
      expect(data.passwordHash).toMatch(/^scrypt\$/);
      expect(JSON.stringify(data)).not.toContain(SENTINEL);
      return Promise.resolve(
        row({ passwordHash: data.passwordHash, windows: [] }),
      );
    });
    const result = await service.create({
      login: 'Ada',
      name: 'Ada Presenter',
      teamId: 9,
      password: SENTINEL,
    });
    expect(result).toMatchObject({
      login: 'ada',
      passwordSet: true,
      active: true,
      anyTime: false,
      windows: [],
    });
    expect(result).not.toHaveProperty('passwordHash');
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it('create stores windows only for a program that has a RadioDaypartGrid row', async () => {
    prisma.presenter.create.mockResolvedValue(row());
    await service.create({
      login: 'ada',
      name: 'Ada Presenter',
      password: SENTINEL,
      windows: [
        { programStateId: 7, dayOfWeek: 1, startMinute: 600, endMinute: 660 },
      ],
    });
    expect(prisma.presenter.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          windows: {
            create: [
              {
                programStateId: 7,
                dayOfWeek: 1,
                startMinute: 600,
                endMinute: 660,
              },
            ],
          },
        }),
      }),
    );
  });

  it('create refuses a window for a program with no RadioDaypartGrid row, naming the field only', async () => {
    prisma.radioDaypartGrid.findMany.mockResolvedValueOnce([]);
    const attempt = service.create({
      login: 'ada',
      name: 'Ada Presenter',
      password: SENTINEL,
      windows: [
        { programStateId: 99, dayOfWeek: 1, startMinute: 600, endMinute: 660 },
      ],
    });
    const error = await expectRedacted(attempt);
    expect((error as Error).message).toContain(
      'windows[0].programStateId has no daypart grid',
    );
    expect(prisma.presenter.create).not.toHaveBeenCalled();
  });

  it('create refuses a duplicate login as a conflict that names no value', async () => {
    prisma.presenter.create.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    const attempt = service.create({
      login: SENTINEL_LOGIN,
      name: 'X',
      password: SENTINEL,
    });
    const error = await expectRedacted(attempt);
    expect(error).toBeInstanceOf(ConflictException);
  });

  it('validation errors name fields and never echo the input', async () => {
    const cases: Array<[unknown, string]> = [
      [
        { login: `${SENTINEL} bad`, name: 'x', password: SENTINEL },
        'login must be',
      ],
      [{ login: 'ada', name: '', password: SENTINEL }, 'name must be'],
      [
        { login: 'ada', name: 'x', password: 'short' },
        'password must be 12 to 256 bytes',
      ],
      [
        { login: 'ada', name: 'x', password: SENTINEL, teamId: SENTINEL },
        'teamId must be',
      ],
      [
        { login: 'ada', name: 'x', password: SENTINEL, active: SENTINEL },
        'active must be true or false',
      ],
      [null, 'body must be an object'],
    ];
    for (const [input, message] of cases) {
      const error = await service
        .create(input)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain(SENTINEL);
      expect((error as Error).message).not.toContain(SENTINEL_LOGIN);
    }
    expect(prisma.presenter.create).not.toHaveBeenCalled();
  });

  it('list returns every presenter with passwordSet and no hash', async () => {
    prisma.presenter.findMany.mockResolvedValue([
      row(),
      row({ id: 5, login: 'bea' }),
    ]);
    const result = await service.list();
    expect(result.map((item) => item.login)).toEqual(['ada', 'bea']);
    expect(result.every((item) => item.passwordSet)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('scrypt$');
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it('get returns one presenter, and a missing one is not found', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    const found = await service.get(4);
    expect(found).toMatchObject({
      id: 4,
      passwordSet: true,
    });
    expect(JSON.stringify(found)).not.toContain(SENTINEL);
    prisma.presenter.findUnique.mockResolvedValueOnce(null);
    const getError = await expectRedacted(service.get(404));
    expect(getError).toBeInstanceOf(NotFoundException);
  });

  it('update with a new password rehashes it and never returns it', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.update.mockImplementation(({ data }) => {
      expect(JSON.stringify(data)).not.toContain(SENTINEL);
      return Promise.resolve(
        row({ passwordHash: data.passwordHash, name: 'Renamed' }),
      );
    });
    const result = await service.update(4, {
      name: 'Renamed',
      password: SENTINEL,
    });
    expect(result).toMatchObject({ name: 'Renamed', passwordSet: true });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it('update of a missing presenter is not found and writes nothing', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(null);
    const error = await expectRedacted(
      service.update(4, { name: 'x', password: SENTINEL }),
    );
    expect(error).toBeInstanceOf(NotFoundException);
    expect(prisma.presenter.update).not.toHaveBeenCalled();
  });

  it('replaceWindows replaces only the named program and keeps its other windows', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.findUnique.mockResolvedValue(row());
    prisma.presenter.findUnique.mockResolvedValue(row());
    prisma.presenter.findUniqueOrThrow = jest
      .fn()
      .mockResolvedValue(row({ windows: [] }));
    prisma.$transaction.mockImplementationOnce(
      (callback: (client: unknown) => unknown) =>
        Promise.resolve(
          callback({
            presenterWindow: prisma.presenterWindow,
            presenter: {
              findUniqueOrThrow: prisma.presenter.findUniqueOrThrow,
            },
          }),
        ),
    );
    const result = await service.replaceWindows(4, 7, {
      windows: [{ dayOfWeek: 2, startMinute: 0, endMinute: 60 }],
    });
    expect(prisma.presenterWindow.deleteMany).toHaveBeenCalledWith({
      where: { presenterId: 4, programStateId: 7 },
    });
    expect(prisma.presenterWindow.createMany).toHaveBeenCalledWith({
      data: [
        {
          presenterId: 4,
          programStateId: 7,
          dayOfWeek: 2,
          startMinute: 0,
          endMinute: 60,
        },
      ],
    });
    expect(result).toHaveProperty('passwordSet', true);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it('replaceWindows refuses a program with no RadioDaypartGrid row', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.radioDaypartGrid.findMany.mockResolvedValueOnce([]);
    const error = await expectRedacted(
      service.replaceWindows(4, 8, [
        { dayOfWeek: 2, startMinute: 0, endMinute: 60 },
      ]),
    );
    expect((error as Error).message).toContain(
      'programStateId has no daypart grid',
    );
    expect(prisma.presenterWindow.deleteMany).not.toHaveBeenCalled();
  });

  it('delete removes the presenter and reports it deleted; a missing one is not found', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    const result = await service.delete(4);
    expect(result).toEqual({ deleted: true });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(prisma.presenter.delete).toHaveBeenCalledWith({ where: { id: 4 } });
    prisma.presenter.findUnique.mockResolvedValueOnce(null);
    const error = await expectRedacted(service.delete(4));
    expect(error).toBeInstanceOf(NotFoundException);
  });
});

describe('PresenterService edge paths', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: PresenterService;

  beforeEach(() => {
    prisma = makePrisma();
    service = new PresenterService(prisma as never);
  });

  it('create names a window that has no program, and never echoes the input', async () => {
    const error = await expectRedacted(
      service.create({
        login: 'ada',
        name: 'Ada Presenter',
        password: SENTINEL,
        windows: [{ dayOfWeek: 1, startMinute: 0, endMinute: 60 }],
      }),
    );
    expect((error as Error).message).toContain(
      'windows[0].programStateId is required',
    );
    expect(prisma.presenter.create).not.toHaveBeenCalled();
  });

  it('create rethrows a failure that is not a duplicate login', async () => {
    prisma.presenter.create.mockRejectedValueOnce(new Error('connection lost'));
    const error = await expectRedacted(
      service.create({ login: 'ada', name: 'Ada', password: SENTINEL }),
    );
    expect((error as Error).message).toBe('connection lost');
  });

  it('update sets active and anyTime, and returns passwordSet without the hash', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.update.mockImplementation(({ data }) =>
      Promise.resolve(
        row({ active: data.active, anyTime: data.anyTime, windows: [] }),
      ),
    );
    const result = await service.update(4, {
      active: false,
      anyTime: true,
      teamId: null,
    });
    expect(prisma.presenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { active: false, anyTime: true, teamId: null },
      }),
    );
    expect(result).toMatchObject({
      active: false,
      anyTime: true,
      passwordSet: true,
    });
    expect(result).not.toHaveProperty('passwordHash');
  });

  it('update reports a duplicate login as a conflict naming no value', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.update.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    const attempt = service.update(4, {
      login: SENTINEL_LOGIN,
      password: SENTINEL,
    });
    const error = await expectRedacted(attempt);
    expect(error).toBeInstanceOf(ConflictException);
  });

  it('update rethrows a failure that is not a duplicate login', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.update.mockRejectedValueOnce(new Error('connection lost'));
    const error = await expectRedacted(
      service.update(4, { name: 'Renamed', password: SENTINEL }),
    );
    expect(error).not.toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe('connection lost');
  });

  it('rethrows a non-object or null failure as is, never as a conflict', async () => {
    prisma.presenter.create.mockRejectedValueOnce('socket closed');
    await expect(
      service.create({ login: 'ada', name: 'Ada', password: SENTINEL }),
    ).rejects.toBe('socket closed');
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.update.mockRejectedValueOnce(null);
    await expect(service.update(4, { name: 'Renamed' })).rejects.toBeNull();
  });

  it('create takes explicit active and anyTime flags', async () => {
    prisma.presenter.create.mockResolvedValue(row({ windows: [] }));
    await service.create({
      login: 'ada',
      name: 'Ada Presenter',
      password: SENTINEL,
      active: false,
      anyTime: true,
      teamId: null,
    });
    expect(prisma.presenter.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          active: false,
          anyTime: true,
          teamId: null,
        }),
      }),
    );
  });

  it('create rejects malformed fields by name without echoing them', async () => {
    const cases: Array<[unknown, string]> = [
      [{ login: 42, name: 'x', password: SENTINEL }, 'login must be'],
      [{ login: 'ada', name: 42, password: SENTINEL }, 'name must be'],
      [
        { login: 'ada', name: 'x'.repeat(121), password: SENTINEL },
        'name must be',
      ],
      [
        { login: 'ada', name: 'x', password: SENTINEL, teamId: 1.5 },
        'teamId must be',
      ],
      [
        { login: 'ada', name: 'x', password: SENTINEL, teamId: 0 },
        'teamId must be',
      ],
      [
        { login: 'ada', name: 'x', password: SENTINEL, anyTime: SENTINEL },
        'anyTime must be true or false',
      ],
      [[], 'body must be an object'],
      [SENTINEL, 'body must be an object'],
    ];
    for (const [input, message] of cases) {
      const error = await service
        .create(input)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain(SENTINEL);
    }
    expect(prisma.presenter.create).not.toHaveBeenCalled();
  });

  it('replaceWindows with no windows clears the program and creates none', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    prisma.presenter.findUniqueOrThrow.mockResolvedValueOnce(
      row({ windows: [] }),
    );
    const result = await service.replaceWindows(4, 7, { windows: [] });
    expect(prisma.presenterWindow.deleteMany).toHaveBeenCalledWith({
      where: { presenterId: 4, programStateId: 7 },
    });
    expect(prisma.presenterWindow.createMany).not.toHaveBeenCalled();
    expect(result.windows).toEqual([]);
  });

  it('update rejects a non-boolean flag without echoing it', async () => {
    prisma.presenter.findUnique.mockResolvedValueOnce(row());
    const error = await service
      .update(4, { anyTime: SENTINEL })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe('anyTime must be true or false');
  });

  it('replaceWindows refuses a program id that is not a positive integer', async () => {
    const error = await expectRedacted(
      service.replaceWindows(4, 0, { windows: [] }),
    );
    expect((error as Error).message).toContain(
      'programStateId must be a positive integer',
    );
    expect(prisma.presenter.findUnique).not.toHaveBeenCalled();
  });
});
