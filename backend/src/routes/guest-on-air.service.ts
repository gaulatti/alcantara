import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import { readProgramTeam } from '../tenancy/program-team';
import { sceneGuestSlot } from '../webrtc/public-output';
import { forTeam } from '../tenancy/scoped-prisma';
import { RoutesService, type ProgramFlags } from './routes.service';
import type { SourceKey } from './routes.contract';

/** The component a guest scene draws, and the metadata key of the scenes built here. */
const GUEST_COMPONENT = 'webrtc-guest';
const BUILT_IN = 'builtInGuest';

interface BuiltInGuest {
  programId: string;
  slot: number;
  /** The scene that was on air before this guest was put on, restored when they are taken off. */
  previousSceneId: number | null;
  /** The guest's Program route as Put on air found it, when it had to turn the picture on. */
  route: ProgramFlags | null;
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
        route:
          typeof value.route?.programVideo === 'boolean' &&
          typeof value.route.programAudio === 'boolean'
            ? value.route
            : null,
      }
    : null;
}

/** The TAKE gate's refusal names the sources it checked. */
function isNotReady(error: ConflictException): boolean {
  const response = error.getResponse();
  return (
    typeof response === 'object' && response !== null && 'checks' in response
  );
}

/**
 * One control per guest: put them on Program full frame, or take them off, without building a scene by hand. Under it
 * is an ordinary scene per program and slot, created when missing, and the ordinary scene TAKE with its readiness gate.
 * Audio moves only where the guest's route has audio-follows-video on. Television only: a radio program has no scenes.
 */
@Injectable()
export class GuestOnAirService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly programs: ProgramService,
    private readonly routes: RoutesService,
    private readonly metrics: ManagedMetricsService,
  ) {}

  /** Which guest slot the scene on air carries, if any. */
  async get(programIdValue: unknown): Promise<GuestOnAirState> {
    const { programId, active } = await this.read(programIdValue);
    const slot = active ? sceneGuestSlot(active) : null;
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
    const sourceKey = `guest:${slot}` as SourceKey;
    if (active && sceneGuestSlot(active) === slot) {
      const held = await this.routes.showPicture(programId, sourceKey);
      if (held) await this.routes.followVideoAudio(programId, sourceKey);
      if (held && builtInOf(active)?.programId === programId)
        await this.rememberRoute(programId, active, held);
      return;
    }
    const scene =
      assigned.find((row) => {
        const built = builtInOf(row);
        return built?.programId === programId && built.slot === slot;
      }) ?? (await this.create(programId, slot));
    // The route first, so the scene never reaches air with its guest hidden. It shows nowhere until the TAKE.
    const held = await this.routes.showPicture(programId, sourceKey);
    try {
      await this.rememberRoute(programId, scene, held);
      await this.programs.activateScene(scene.id, programId, null, {
        activeSceneId: active?.id ?? null,
      });
    } catch (error) {
      if (held) await this.routes.restoreProgram(programId, sourceKey, held);
      throw error;
    }
    // Only now, with the scene on air, does audio that follows video reach Program.
    if (held) await this.routes.followVideoAudio(programId, sourceKey);
    // The guest this one replaces gets their own route back.
    if (active) await this.releaseRoute(programId, active);
  }

  private async rememberRoute(
    programId: string,
    scene: SceneRow,
    route: ProgramFlags | null,
  ): Promise<void> {
    const built = builtInOf(scene);
    const library = await this.library(programId);
    await library.scene.update({
      where: { id: scene.id },
      data: {
        metadata: JSON.stringify({
          ...metadataOf(scene),
          [BUILT_IN]: { ...built, route },
        }),
      },
    });
  }

  /** Restores the route a built-in guest scene turned on, once that scene has left Program. */
  private async releaseRoute(
    programId: string,
    scene: SceneRow,
  ): Promise<void> {
    const built = builtInOf(scene);
    if (built?.programId !== programId || !built.route) return;
    await this.routes.restoreProgram(
      programId,
      `guest:${built.slot}` as SourceKey,
      built.route,
    );
    await this.rememberRoute(programId, scene, null);
  }

  /**
   * Takes the guest off by returning to what was on before. It never cuts to black on a failure: Program is left as
   * it is and the refusal says why. Black only where black was what was on before.
   */
  private async takeOff(programIdValue: unknown, slot: number): Promise<void> {
    const { programId, active, assigned } = await this.read(programIdValue);
    if (!active || sceneGuestSlot(active) !== slot)
      throw new ConflictException({
        message:
          'This guest is no longer on Program: someone else changed it. Nothing was done.',
      });
    const built = builtInOf(active);
    if (built?.programId !== programId)
      throw new ConflictException({
        message: `This guest is on air through the scene "${active.name}". Take another scene to remove them.`,
      });
    const expected = { activeSceneId: active.id };
    if (built.previousSceneId === null) {
      await this.programs.takeProgramOffAir(programId, expected);
    } else {
      const previous = assigned.find((row) => row.id === built.previousSceneId);
      if (!previous)
        throw new ConflictException({
          message:
            'The scene from before is no longer on this program. Take another scene to remove the guest.',
        });
      try {
        await this.programs.activateScene(
          previous.id,
          programId,
          null,
          expected,
        );
      } catch (error) {
        if (!(error instanceof ConflictException && isNotReady(error)))
          throw error;
        throw new ConflictException({
          message: `"${previous.name}" is not ready to go back on air. Program is unchanged: take another scene.`,
        });
      }
    }
    await this.releaseRoute(programId, active);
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
