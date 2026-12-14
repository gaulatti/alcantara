import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { PresenterAccess } from '../tenancy/presenter-access';
import {
  hashPresenterPassword,
  isAcceptablePresenterPassword,
} from './presenter-password';
import {
  parsePresenterWindows,
  parseProgramStateId,
  type PresenterWindowInput,
} from './presenter-time';

const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export interface PresenterWindowView {
  programStateId: number;
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
}

/** What the console and the service ever return about a presenter: never the password or its hash. */
export interface PresenterView {
  id: number;
  login: string;
  name: string;
  teamId: number | null;
  active: boolean;
  anyTime: boolean;
  passwordSet: boolean;
  windows: PresenterWindowView[];
  createdAt: Date;
  updatedAt: Date;
}

interface PresenterRow {
  id: number;
  login: string;
  name: string;
  teamId: number | null;
  passwordHash: string;
  active: boolean;
  anyTime: boolean;
  createdAt: Date;
  updatedAt: Date;
  windows: PresenterWindowView[];
}

const WINDOW_SELECT = {
  programStateId: true,
  dayOfWeek: true,
  startMinute: true,
  endMinute: true,
} as const;

/** Reads the fields of a row the response needs; the hash is read only to say whether it is set. */
function toView(row: PresenterRow): PresenterView {
  return {
    id: row.id,
    login: row.login,
    name: row.name,
    teamId: row.teamId,
    active: row.active,
    anyTime: row.anyTime,
    passwordSet: row.passwordHash.length > 0,
    windows: row.windows.map((window) => ({
      programStateId: window.programStateId,
      dayOfWeek: window.dayOfWeek,
      startMinute: window.startMinute,
      endMinute: window.endMinute,
    })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseId(value: unknown): number {
  return parseProgramStateId(value, 'id');
}

function parseLogin(value: unknown): string {
  const login = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!LOGIN_PATTERN.test(login)) {
    throw new BadRequestException(
      'login must be 2 to 64 characters: lowercase letters, digits, dot, dash or underscore',
    );
  }
  return login;
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 120) {
    throw new BadRequestException('name must be 1 to 120 characters');
  }
  return name;
}

function parseTeamId(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new BadRequestException(
      'teamId must be a positive integer when given',
    );
  }
  return value;
}

function parseFlag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean')
    throw new BadRequestException(`${field} must be true or false`);
  return value;
}

function parsePassword(value: unknown): string {
  if (!isAcceptablePresenterPassword(value)) {
    throw new BadRequestException('password must be 12 to 256 bytes');
  }
  return value;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('body must be an object');
  }
  return value as Record<string, unknown>;
}

/**
 * Presenter CRUD (gaulatti/alcantara#925). Every method returns a PresenterView: `passwordSet`, never a
 * password or a hash. Errors name fields only; no value is echoed or logged.
 */
@Injectable()
export class PresenterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly presenters: PresenterAccess,
  ) {}

  async list(): Promise<PresenterView[]> {
    const rows = await this.presenters.db().presenter.findMany({
      orderBy: { login: 'asc' },
      include: { windows: { select: WINDOW_SELECT } },
    });
    return rows.map((row) => toView(row as PresenterRow));
  }

  async get(id: unknown): Promise<PresenterView> {
    return toView(await this.require(parseId(id)));
  }

  async create(body: unknown): Promise<PresenterView> {
    const input = asObject(body);
    const data = {
      login: parseLogin(input.login),
      name: parseName(input.name),
      teamId: parseTeamId(input.teamId),
      passwordHash: await hashPresenterPassword(parsePassword(input.password)),
      active:
        input.active === undefined ? true : parseFlag(input.active, 'active'),
      anyTime:
        input.anyTime === undefined
          ? false
          : parseFlag(input.anyTime, 'anyTime'),
    };
    const windows =
      input.windows === undefined ? [] : parsePresenterWindows(input.windows);
    const windowRows = windows.map((window, index) =>
      this.windowRow(window, index),
    );
    await this.requireGrids(
      windowRows.map((window) => window.programStateId),
      'windows',
    );
    try {
      const row = await this.presenters.db().$transaction(async (tx) => {
        const created = await tx.presenter.create({
          data: { ...data, windows: { create: windowRows } },
          include: { windows: { select: WINDOW_SELECT } },
        });
        return created;
      });
      return toView(row as PresenterRow);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('login is already in use');
      throw error;
    }
  }

  async update(id: unknown, body: unknown): Promise<PresenterView> {
    const presenterId = parseId(id);
    await this.require(presenterId);
    const input = asObject(body);
    const data: Record<string, unknown> = {};
    if (input.login !== undefined) data.login = parseLogin(input.login);
    if (input.name !== undefined) data.name = parseName(input.name);
    if (input.teamId !== undefined) data.teamId = parseTeamId(input.teamId);
    if (input.active !== undefined)
      data.active = parseFlag(input.active, 'active');
    if (input.anyTime !== undefined)
      data.anyTime = parseFlag(input.anyTime, 'anyTime');
    if (input.password !== undefined) {
      data.passwordHash = await hashPresenterPassword(
        parsePassword(input.password),
      );
    }
    try {
      const row = await this.presenters.db().presenter.update({
        where: { id: presenterId },
        data,
        include: { windows: { select: WINDOW_SELECT } },
      });
      return toView(row as PresenterRow);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('login is already in use');
      throw error;
    }
  }

  /**
   * Replaces one program's windows of a presenter (gaulatti/alcantara#925). Refused for a program with no
   * RadioDaypartGrid row. The other programs' windows are untouched.
   */
  async replaceWindows(
    id: unknown,
    programStateId: unknown,
    body: unknown,
  ): Promise<PresenterView> {
    const presenterId = parseId(id);
    const programId = parseProgramStateId(programStateId);
    await this.require(presenterId);
    const windows = parsePresenterWindows(
      Array.isArray(body) ? body : asObject(body).windows,
    ).map((window) => ({
      dayOfWeek: window.dayOfWeek,
      startMinute: window.startMinute,
      endMinute: window.endMinute,
      programStateId: programId,
    }));
    await this.requireGrids([programId], 'programStateId');
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.presenterWindow.deleteMany({
        where: { presenterId, programStateId: programId },
      });
      if (windows.length) {
        await tx.presenterWindow.createMany({
          data: windows.map((window) => ({ ...window, presenterId })),
        });
      }
      return tx.presenter.findUniqueOrThrow({
        where: { id: presenterId },
        include: { windows: { select: WINDOW_SELECT } },
      });
    });
    return toView(row as PresenterRow);
  }

  async delete(id: unknown): Promise<{ deleted: true }> {
    const presenterId = parseId(id);
    await this.require(presenterId);
    await this.presenters.db().presenter.delete({ where: { id: presenterId } });
    return { deleted: true };
  }

  private async require(id: number): Promise<PresenterRow> {
    const row = await this.presenters.db().presenter.findUnique({
      where: { id },
      include: { windows: { select: WINDOW_SELECT } },
    });
    if (!row) throw new NotFoundException('presenter not found');
    return row as PresenterRow;
  }

  /** A window's program needs its RadioDaypartGrid row; the error names the field and its position only. */
  private async requireGrids(
    programStateIds: number[],
    field: string,
  ): Promise<void> {
    const unique = [...new Set(programStateIds)];
    if (!unique.length) return;
    const grids = await this.prisma.radioDaypartGrid.findMany({
      where: { programStateId: { in: unique } },
      select: { programStateId: true },
    });
    const known = new Set(grids.map((grid) => grid.programStateId));
    const index = programStateIds.findIndex((id) => !known.has(id));
    if (index !== -1) {
      throw new BadRequestException(
        field === 'windows'
          ? `windows[${index}].programStateId has no daypart grid`
          : 'programStateId has no daypart grid',
      );
    }
  }

  private windowRow(
    window: Omit<PresenterWindowInput, 'programStateId'> & {
      programStateId?: number;
    },
    index: number,
  ): PresenterWindowInput {
    if (window.programStateId === undefined) {
      throw new BadRequestException(
        `windows[${index}].programStateId is required`,
      );
    }
    return {
      programStateId: window.programStateId,
      dayOfWeek: window.dayOfWeek,
      startMinute: window.startMinute,
      endMinute: window.endMinute,
    };
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
