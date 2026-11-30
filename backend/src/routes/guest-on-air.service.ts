import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import { readProgramTeam } from '../tenancy/program-team';
import { forTeam } from '../tenancy/scoped-prisma';
import { RoutesService } from './routes.service';
import type { SourceKey } from './routes.contract';

/** The component a guest scene draws, and the metadata key of the scenes built here. */
const GUEST_COMPONENT = 'webrtc-guest';
const BUILT_IN = 'builtInGuest';

interface BuiltInGuest {
  programId: string;
  slot: number;
  /** The scene that was on air before this guest was put on, restored when they are taken off. */
  previousSceneId: number | null;
}

export interface GuestOnAir {
  slot: number;
  /** True for the scene built here, which "Take off air" can undo; false for a scene someone composed. */
  builtIn: boolean;
  sceneId: number;
  sceneName: string;
}

export interface GuestOnAirState {
  programId: string;
  guests: GuestOnAir[];
}

interface SceneRow {
  id: number;
  name: string;
  metadata: string | null;
  externalSourceId: string | null;
  layout: { componentType: string };
}

function metadataOf(scene: {
  metadata: string | null;
}): Record<string, unknown> {
  try {
    const parsed: unknown = scene.metadata ? JSON.parse(scene.metadata) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function builtInOf(scene: { metadata: string | null }): BuiltInGuest | null {
  const value = metadataOf(scene)[BUILT_IN] as
    | Partial<BuiltInGuest>
    | undefined;
  return value &&
    typeof value.programId === 'string' &&
    Number.isInteger(value.slot)
    ? {
        programId: value.programId,
        slot: value.slot as number,
        previousSceneId: Number.isInteger(value.previousSceneId)
          ? (value.previousSceneId as number)
          : null,
      }
    : null;
}

/** The guest slot a scene puts on Program, or null when it carries none or names no valid slot. */
function guestSlotOf(scene: SceneRow): number | null {
  const draws = scene.layout.componentType
    .split(',')
    .some((component) => component.trim() === GUEST_COMPONENT);
  if (!draws) return null;
  const props = metadataOf(scene)[GUEST_COMPONENT] as
    | { slotNumber?: unknown }
    | undefined;
  const slot = Number(props?.slotNumber);
  return Number.isInteger(slot) && slot >= 1 && slot <= 6 ? slot : null;
}

/**
 * One control per guest: put them on Program full frame, or take them off, without building a scene by hand. Under it
 * is an ordinary scene per program and slot, created when missing, and the ordinary scene TAKE with its readiness gate.
 * Audio moves only where the guest's route has audio-follows-video on. Television only: a radio program has no scenes.
 */
@Injectable()
export class GuestOnAirService {
  private readonly logger = new Logger(GuestOnAirService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly programs: ProgramService,
    private readonly routes: RoutesService,
    private readonly metrics: ManagedMetricsService,
  ) {}

  /** Which guest slot the scene on air carries, if any. */
  async get(programIdValue: unknown): Promise<GuestOnAirState> {
    const { programId, active } = await this.read(programIdValue);
    const slot = active ? guestSlotOf(active) : null;
    return {
      programId,
      guests:
        active && slot
          ? [
              {
                slot,
                builtIn: builtInOf(active)?.programId === programId,
                sceneId: active.id,
                sceneName: active.name,
              },
            ]
          : [],
    };
  }

  async set(
    programIdValue: unknown,
    slotValue: unknown,
    body: unknown,
  ): Promise<GuestOnAirState> {
    const slot = Number(slotValue);
    if (!Number.isInteger(slot) || slot < 1 || slot > 6)
      throw new BadRequestException('slot is a guest slot from 1 to 6');
    const onAir = (body as { onAir?: unknown } | null)?.onAir;
    if (typeof onAir !== 'boolean')
      throw new BadRequestException('onAir is true or false');
    const action = onAir ? 'put_on' : 'take_off';
    try {
      if (onAir) await this.putOn(programIdValue, slot);
      else await this.takeOff(programIdValue, slot);
    } catch (error) {
      this.metrics.recordGuestOnAir(
        action,
        error instanceof ConflictException ||
          error instanceof BadRequestException
          ? 'refused'
          : 'failed',
      );
      throw error;
    }
    this.metrics.recordGuestOnAir(action, 'success');
    return this.get(programIdValue);
  }

  private async putOn(programIdValue: unknown, slot: number): Promise<void> {
    const { programId, active, assigned } = await this.read(programIdValue);
    if (!active || guestSlotOf(active) !== slot) {
      const scene =
        assigned.find((row) => {
          const built = builtInOf(row);
          return built?.programId === programId && built.slot === slot;
        }) ?? (await this.create(programId, slot));
      // Replacing one guest with another keeps what was on before the first of them.
      const current = active ? builtInOf(active) : null;
      const previousSceneId = current
        ? current.previousSceneId
        : (active?.id ?? null);
      const library = await this.library(programId);
      await library.scene.update({
        where: { id: scene.id },
        data: {
          metadata: JSON.stringify({
            ...metadataOf(scene),
            [BUILT_IN]: { programId, slot, previousSceneId },
          }),
        },
      });
      await this.programs.activateScene(scene.id, programId, null);
    }
    await this.showPicture(programId, slot);
  }

  private async takeOff(programIdValue: unknown, slot: number): Promise<void> {
    const { programId, active, assigned } = await this.read(programIdValue);
    if (!active || guestSlotOf(active) !== slot) return;
    const built = builtInOf(active);
    if (built?.programId !== programId)
      throw new ConflictException({
        message: `This guest is on air through the scene "${active.name}". Take another scene to remove them.`,
      });
    const previous = assigned.find((row) => row.id === built.previousSceneId);
    if (previous) {
      try {
        await this.programs.activateScene(previous.id, programId, null);
        return;
      } catch (error) {
        // The scene from before cannot be taken now (a source in it is gone): the guest still comes off.
        this.logger.warn(
          `Program ${programId} could not return to its previous scene (${error instanceof Error ? error.name : 'unknown'}); going off air`,
        );
      }
    }
    await this.programs.takeProgramOffAir(programId);
  }

  /** A route that holds the guest's picture off Program would leave the new scene empty: show it, audio as routed. */
  private async showPicture(programId: string, slot: number): Promise<void> {
    const sourceKey = `guest:${slot}` as SourceKey;
    await this.routes.showPicture(programId, sourceKey);
  }

  private async read(programIdValue: unknown) {
    const programId =
      typeof programIdValue === 'string' ? programIdValue.trim() : '';
    if (!programId) throw new BadRequestException('programId is required');
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      include: {
        activeScene: { include: { layout: true } },
        scenes: {
          orderBy: { position: 'asc' },
          include: { scene: { include: { layout: true } } },
        },
      },
    });
    if (!state) throw new NotFoundException('Program not found');
    if (state.type === 'radio')
      throw new BadRequestException(
        'A radio program has no picture; cue the guest live instead',
      );
    return {
      programId,
      active: state.activeScene as SceneRow | null,
      assigned: state.scenes.map((entry) => entry.scene as SceneRow),
    };
  }

  private async library(programId: string): Promise<PrismaService> {
    const teamId = await readProgramTeam(this.prisma, programId);
    return teamId && teamId > 0
      ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
      : this.prisma;
  }

  /** The program's scene for a slot: one full-frame guest, assigned to the program. */
  private async create(programId: string, slot: number): Promise<SceneRow> {
    const library = await this.library(programId);
    const teamId = (await readProgramTeam(this.prisma, programId)) ?? 0;
    // Layout names are unique across teams.
    const name =
      teamId > 0
        ? `Guest full frame (built in, team ${teamId})`
        : 'Guest full frame (built in)';
    // Two first Put on air clicks (two consoles, or MCP) can both miss the layout: the loser of the unique name reuses it.
    const layout =
      (await library.layout.findFirst({ where: { name } })) ??
      (await library.layout
        .create({
          data: { name, componentType: GUEST_COMPONENT, settings: '{}' },
        })
        .catch(async (error: unknown) => {
          const existing =
            (error as { code?: unknown } | null)?.code === 'P2002'
              ? await library.layout.findFirst({ where: { name } })
              : null;
          if (!existing) throw error;
          return existing;
        }));
    const scene = await library.scene.create({
      data: {
        name: `Guest ${slot} full frame (${programId})`,
        layoutId: layout.id,
        metadata: JSON.stringify({
          [GUEST_COMPONENT]: {
            slotNumber: slot,
            objectFit: 'cover',
            showStatus: false,
          },
          [BUILT_IN]: { programId, slot, previousSceneId: null },
        }),
      },
      include: { layout: true },
    });
    await this.programs.addSceneToProgram(scene.id, programId);
    return scene as SceneRow;
  }
}
