import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import { readProgramTeam } from '../tenancy/program-team';
import {
  SCENE_GUEST_SLOTS_MAX,
  sceneGuestScreen,
  sceneGuestSlots,
  type SceneGuestScreen,
} from '../webrtc/public-output';
import { forTeam } from '../tenancy/scoped-prisma';
import { WebrtcService } from '../webrtc/webrtc.service';
import { RoutesService, type ProgramFlags } from './routes.service';
import type { SourceKey } from './routes.contract';
import { TAKE_GATE, type TakeGate } from './take-gate';

/** The component a guest scene draws, and the metadata key of the scenes built here. */
const GUEST_COMPONENT = 'webrtc-guest';
const BUILT_IN = 'builtInGuest';
/** Components that fill the frame with a picture of their own. */
const PICTURE = /slideshow|video|stream|bumper/;

interface BuiltInGuest {
  programId: string;
  slot: number;
  /** The scene that was on air before this guest was put on, restored when they are taken off. */
  previousSceneId: number | null;
  /** The guest's Program route as Put on air found it, when it had to turn the picture on. */
  route: ProgramFlags | null;
  /** The same, by slot, for each guest added beside the first while the scene was on air. */
  addedRoutes: Record<string, ProgramFlags>;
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
  /** The slot of the guest on air given the large place; null when all are the same size. */
  featured: number | null;
  /**
   * The guest's shared screen put on air beside them; null for none. It is one share: when the guest stops it the
   * picture goes back to the guests alone, and the next one stays off air until it is put on.
   */
  screen: SceneGuestScreen | null;
}

/** How a guest scene arranges those it shows. */
interface Look {
  featured: number | null;
  screen: SceneGuestScreen | null;
}
const PLAIN: Look = { featured: null, screen: null };

interface SceneRow {
  id: number;
  name: string;
  metadata: string | null;
  externalSourceId: string | null;
  layout: { componentType: string };
}

/** What a scene on air lends to the guest scene that is dressed like it. */
interface CarriedLook {
  chyronText?: string | null;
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
        addedRoutes:
          value.addedRoutes && typeof value.addedRoutes === 'object'
            ? value.addedRoutes
            : {},
      }
    : null;
}

/** The featured slot a scene stores, while that guest is one of those it shows. */
function featuredOf(scene: { metadata: string | null }, slots: number[]) {
  const props = metadataOf(scene)[GUEST_COMPONENT] as
    | { featuredSlot?: unknown }
    | undefined;
  return slots.find((slot) => slot === props?.featuredSlot) ?? null;
}

/** What a scene's look becomes when it shows `slots`: whatever belongs to a guest who left goes with them. */
function lookOf(scene: SceneRow, slots: number[]): Look {
  const screen = sceneGuestScreen(scene);
  return {
    featured: featuredOf(scene, slots),
    screen: screen && slots.includes(screen.slot) ? screen : null,
  };
}

/** The TAKE gate's refusal names the sources it checked. */
function isNotReady(error: ConflictException): boolean {
  const response = error.getResponse();
  return (
    typeof response === 'object' && response !== null && 'checks' in response
  );
}

/**
 * One control per guest: put them on Program, or take them off, without building a scene by hand. The first guest goes
 * on full frame; each one put on after that joins those already on, and the picture is shared between them (up to
 * six); taking one off leaves the rest. Under it is an ordinary scene per program and slot, created when missing, and
 * the ordinary scene TAKE with its readiness gate; a guest who joins is checked by the same gate.
 * Audio moves only where the guest's route has audio-follows-video on. Television only: a radio program has no scenes.
 */
@Injectable()
export class GuestOnAirService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly programs: ProgramService,
    private readonly routes: RoutesService,
    private readonly metrics: ManagedMetricsService,
    @Inject(TAKE_GATE) private readonly gate: TakeGate,
    private readonly webrtc: WebrtcService,
  ) {}

  /** A scene change puts a held route back by itself; this tells the streams about it. */
  onModuleInit(): void {
    this.programs.onRouteReleased((programId, sourceKey) =>
      this.routes.announceRoute(programId, sourceKey),
    );
  }

  /** Which guest slots the scene on air carries, if any. */
  async get(programIdValue: unknown): Promise<GuestOnAirState> {
    const { programId, active } = await this.read(programIdValue);
    const slots = active ? sceneGuestSlots(active) : [];
    return {
      programId,
      guests: active
        ? slots.map((slot) => ({
            slot,
            builtIn: builtInOf(active)?.programId === programId,
            sceneId: active.id,
            sceneName: active.name,
          }))
        : [],
      featured: active ? featuredOf(active, slots) : null,
      screen: sceneGuestScreen(active),
    };
  }

  /**
   * Gives a guest on air the large place, or makes everyone the same size again. It moves boxes on the scene on air
   * and nothing else: no TAKE, no route. The mark lasts while that guest stays on; the brand package decides for
   * which counts it shows (three and five in Giorgia).
   */
  async feature(
    programIdValue: unknown,
    slotValue: unknown,
    body: unknown,
  ): Promise<GuestOnAirState> {
    const slot = this.slotOf(slotValue);
    const featured = (body as { featured?: unknown } | null)?.featured;
    if (typeof featured !== 'boolean')
      throw new BadRequestException('featured is true or false');
    const { programId, active } = await this.read(programIdValue);
    const shown = this.builtInWith(programId, active, slot);
    const look = lookOf(shown.scene, shown.slots);
    // Unfeaturing someone else's place is not this guest's to undo.
    const next = featured
      ? slot
      : look.featured === slot
        ? null
        : look.featured;
    if (next !== look.featured)
      await this.arrange(programId, shown, { ...look, featured: next });
    return this.get(programId);
  }

  /**
   * Puts the screen a guest is sharing now on air beside the guests, or takes it off. One screen is on at a time, so
   * a second replaces the first. The guest goes on with it when they are not on yet. Its sound is on air only when
   * asked for.
   */
  async setScreen(
    programIdValue: unknown,
    slotValue: unknown,
    body: unknown,
  ): Promise<GuestOnAirState> {
    const slot = this.slotOf(slotValue);
    const { onAir, sound = false } = (body ?? {}) as {
      onAir?: unknown;
      sound?: unknown;
    };
    if (typeof onAir !== 'boolean')
      throw new BadRequestException('onAir is true or false');
    if (typeof sound !== 'boolean')
      throw new BadRequestException('sound is true or false');
    let { programId, active } = await this.read(programIdValue);
    if (!onAir) {
      // Already off, or another guest's: nothing to do.
      if (sceneGuestScreen(active)?.slot !== slot) return this.get(programId);
      const shown = this.builtInWith(programId, active, slot);
      const look = lookOf(shown.scene, shown.slots);
      await this.arrange(programId, shown, { ...look, screen: null });
      return this.get(programId);
    }
    const track = await this.sharedScreen(programId, slot);
    if (!active || !sceneGuestSlots(active).includes(slot)) {
      await this.set(programId, slot, { onAir: true });
      ({ programId, active } = await this.read(programId));
    }
    const shown = this.builtInWith(programId, active, slot);
    const look = lookOf(shown.scene, shown.slots);
    await this.arrange(programId, shown, {
      ...look,
      screen: { slot, track, sound },
    });
    return this.get(programId);
  }

  /** The screen track a guest publishes now, read from the room: what is put on air is that share and no other. */
  private async sharedScreen(programId: string, slot: number): Promise<string> {
    const { participants } = await this.webrtc.listParticipants(programId);
    const guest = participants.find(
      (candidate) =>
        candidate.slotNumber === slot &&
        candidate.connectionState === 'connected' &&
        !candidate.screening,
    );
    const track = guest?.tracks.find(
      (candidate) => candidate.source === 'screen_share' && !candidate.muted,
    );
    if (!track)
      throw new ConflictException({
        message: 'This guest is not sharing their screen.',
      });
    return track.sid;
  }

  private slotOf(value: unknown): number {
    const slot = Number(value);
    if (!Number.isInteger(slot) || slot < 1 || slot > 6)
      throw new BadRequestException('slot is a guest slot from 1 to 6');
    return slot;
  }

  /** The built-in scene on air showing this guest, whose arrangement the desk may change; refused otherwise. */
  private builtInWith(
    programId: string,
    active: SceneRow | null,
    slot: number,
  ) {
    const slots = active ? sceneGuestSlots(active) : [];
    if (!active || !slots.includes(slot))
      throw new ConflictException({
        message: 'This guest is not on Program. Put them on air first.',
      });
    const built = builtInOf(active);
    if (built?.programId !== programId)
      throw new ConflictException({
        message: `The guests are on air through the scene "${active.name}", which sets its own layout.`,
      });
    return { scene: active, slots, addedRoutes: built.addedRoutes };
  }

  /** Changes how the guests on air are arranged, and tells the pages. */
  private async arrange(
    programId: string,
    shown: {
      scene: SceneRow;
      slots: number[];
      addedRoutes: Record<string, ProgramFlags>;
    },
    look: Look,
  ): Promise<void> {
    await this.assertStillOnAir(programId, shown.scene.id);
    const scene = await this.writeSlots(
      programId,
      shown.scene,
      shown.slots,
      shown.addedRoutes,
      look,
    );
    this.programs.broadcastUpdate(programId, {
      type: 'scene_update',
      programId,
      scene,
    });
  }

  async set(
    programIdValue: unknown,
    slotValue: unknown,
    body: unknown,
  ): Promise<GuestOnAirState> {
    const slot = this.slotOf(slotValue);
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
    const onNow = active ? sceneGuestSlots(active) : [];
    const activeBuilt = active ? builtInOf(active) : null;
    if (active && onNow.includes(slot)) {
      const held = await this.routes.showPicture(programId, sourceKey);
      if (held) await this.routes.followVideoAudio(programId, sourceKey);
      if (held && activeBuilt?.programId === programId)
        await this.rememberRoute(programId, active, held, slot);
      return;
    }
    // A guest scene built here is on air: this guest joins those already on it.
    if (active && activeBuilt?.programId === programId) {
      await this.join(programId, active, activeBuilt, onNow, slot);
      return;
    }
    const found =
      assigned.find((row) => {
        const built = builtInOf(row);
        return built?.programId === programId && built.slot === slot;
      }) ?? (await this.create(programId, slot));
    // The guest goes into the picture that is on: the scene on air, with the guest behind its graphics.
    const dressed = await this.dress(programId, found, active);
    // It goes on air with this guest alone, whoever shared it the last time.
    const scene = await this.writeSlots(programId, dressed, [slot], {}, PLAIN);
    // The route first, so the scene never reaches air with its guest hidden. It shows nowhere until the TAKE.
    const held = await this.routes.showPicture(programId, sourceKey);
    try {
      if (held) await this.rememberRoute(programId, scene, held);
      await this.programs.activateScene(scene.id, programId, null, {
        activeSceneId: active?.id ?? null,
      });
    } catch (error) {
      if (held) await this.routes.restoreProgram(programId, sourceKey, held);
      throw error;
    }
    // Only now, with the scene on air, does audio that follows video reach Program.
    if (held) await this.routes.followVideoAudio(programId, sourceKey);
  }

  /** Adds a guest beside those the built-in scene on air already shows: checked by the TAKE gate, then announced. */
  private async join(
    programId: string,
    active: SceneRow,
    built: BuiltInGuest,
    onNow: number[],
    slot: number,
  ): Promise<void> {
    if (onNow.length >= SCENE_GUEST_SLOTS_MAX)
      throw new ConflictException({
        message: `Program already shows ${SCENE_GUEST_SLOTS_MAX} guests. Take one off first.`,
      });
    const sourceKey = `guest:${slot}` as SourceKey;
    const checks = await this.gate.check(programId, [sourceKey], {
      requireVideo: true,
    });
    if (checks.some((check) => !check.ready))
      throw new ConflictException({
        message: 'Not every source is ready for TAKE',
        checks,
      });
    await this.assertStillOnAir(programId, active.id);
    const held = await this.routes.showPicture(programId, sourceKey);
    try {
      const scene = await this.writeSlots(programId, active, [...onNow, slot], {
        ...built.addedRoutes,
        ...(held ? { [slot]: held } : {}),
      });
      this.programs.broadcastUpdate(programId, {
        type: 'scene_update',
        programId,
        scene,
      });
    } catch (error) {
      if (held) await this.routes.restoreProgram(programId, sourceKey, held);
      throw error;
    }
    if (held) await this.routes.followVideoAudio(programId, sourceKey);
  }

  /** Takes one guest off a built-in scene that shows several; the others stay as they are. */
  private async leave(
    programId: string,
    active: SceneRow,
    built: BuiltInGuest,
    onNow: number[],
    slot: number,
  ): Promise<void> {
    await this.assertStillOnAir(programId, active.id);
    const { [String(slot)]: held, ...addedRoutes } = built.addedRoutes;
    const scene = await this.writeSlots(
      programId,
      active,
      onNow.filter((shown) => shown !== slot),
      addedRoutes,
    );
    this.programs.broadcastUpdate(programId, {
      type: 'scene_update',
      programId,
      scene,
    });
    const sourceKey = `guest:${slot}` as SourceKey;
    if (held) {
      await this.routes.restoreProgram(programId, sourceKey, held);
      await this.routes.announceRoute(programId, sourceKey);
    }
  }

  private async assertStillOnAir(
    programId: string,
    sceneId: number,
  ): Promise<void> {
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      select: { activeSceneId: true },
    });
    if (state?.activeSceneId !== sceneId)
      throw new ConflictException({
        message: 'Program changed while you pressed: look again and retry',
      });
  }

  /**
   * Stores the guests a built-in scene shows, in order, and the routes Put on air turned on for those who joined.
   * The featured guest and the shared screen are kept while their guest is among them, unless `look` says otherwise.
   */
  private async writeSlots(
    programId: string,
    scene: SceneRow,
    slots: number[],
    addedRoutes: Record<string, ProgramFlags>,
    look: Look = lookOf(scene, slots),
  ): Promise<SceneRow> {
    const metadata = metadataOf(scene);
    const library = await this.library(programId);
    return (await library.scene.update({
      where: { id: scene.id },
      data: {
        metadata: JSON.stringify({
          ...metadata,
          [GUEST_COMPONENT]: {
            ...(metadata[GUEST_COMPONENT] as object),
            slotNumber: slots[0],
            slotNumbers: slots,
            // Absent, not null, when no one is featured and no screen is shown.
            featuredSlot: look.featured ?? undefined,
            screen: look.screen ?? undefined,
          },
          [BUILT_IN]: { ...builtInOf(scene), addedRoutes },
        }),
      },
      include: { layout: true },
    })) as SceneRow;
  }

  private async rememberRoute(
    programId: string,
    scene: SceneRow,
    route: ProgramFlags | null,
    slot?: number,
  ): Promise<void> {
    const built = builtInOf(scene);
    const library = await this.library(programId);
    // The scene's own guest keeps `route`, which leaving the scene puts back; a guest who joined is kept by slot.
    const own = slot === undefined || slot === built?.slot;
    await library.scene.update({
      where: { id: scene.id },
      data: {
        metadata: JSON.stringify({
          ...metadataOf(scene),
          [BUILT_IN]: own
            ? { ...built, route }
            : {
                ...built,
                addedRoutes: {
                  ...built?.addedRoutes,
                  ...(route ? { [slot]: route } : {}),
                },
              },
        }),
      },
    });
  }

  /**
   * Takes the guest off by returning to what was on before. It never cuts to black on a failure: Program is left as
   * it is and the refusal says why. Black only where black was what was on before.
   */
  private async takeOff(programIdValue: unknown, slot: number): Promise<void> {
    const { programId, active, assigned } = await this.read(programIdValue);
    const onNow = active ? sceneGuestSlots(active) : [];
    if (!active || !onNow.includes(slot))
      throw new ConflictException({
        message:
          'This guest is no longer on Program: someone else changed it. Nothing was done.',
      });
    const built = builtInOf(active);
    if (built?.programId !== programId)
      throw new ConflictException({
        message: `This guest is on air through the scene "${active.name}". Take another scene to remove them.`,
      });
    // Others stay on: only this guest leaves the picture.
    if (onNow.length > 1) {
      await this.leave(programId, active, built, onNow, slot);
      return;
    }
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

  /** The layout that draws `componentType`, made once and found by name afterwards. */
  private async layoutFor(
    library: PrismaService,
    name: string,
    componentType: string,
  ) {
    // Two first clicks (two consoles, or MCP) can both miss the layout: the loser of the unique name reuses it.
    return (
      (await library.layout.findFirst({ where: { name } })) ??
      (await library.layout
        .create({ data: { name, componentType, settings: '{}' } })
        .catch(async (error: unknown) => {
          const existing =
            (error as { code?: unknown } | null)?.code === 'P2002'
              ? await library.layout.findFirst({ where: { name } })
              : null;
          if (!existing) throw error;
          return existing;
        }))
    );
  }

  /**
   * Makes the built-in guest scene look like the scene on air, so a guest can be put into any scene: it takes that
   * scene's components (the guest first, behind them), its settings, text and source. With black on air, or a scene
   * that is itself a guest scene built here, it is the plain full-frame guest.
   */
  private async dress(
    programId: string,
    scene: SceneRow,
    active: SceneRow | null,
  ): Promise<SceneRow> {
    const library = await this.library(programId);
    const teamId = (await readProgramTeam(this.prisma, programId)) ?? 0;
    const suffix = teamId > 0 ? `, team ${teamId}` : '';
    const own = metadataOf(scene);
    const carried =
      active && !builtInOf(active) ? (active as SceneRow & CarriedLook) : null;
    const carriedComponents = (carried?.layout.componentType ?? '')
      .split(',')
      .map((component) => component.trim())
      .filter((component) => component && component !== GUEST_COMPONENT);
    // A scene with a full-frame picture (slideshow, video, stream) keeps it: its guests are heard, not seen.
    const heardOnly = carriedComponents.some((component) =>
      PICTURE.test(component),
    );
    const components = carriedComponents;
    const layout = components.length
      ? await this.layoutFor(
          library,
          `Guest with ${components.join(' + ')} (built in${suffix})`,
          [GUEST_COMPONENT, ...components].join(','),
        )
      : await this.layoutFor(
          library,
          `Guest full frame (built in${suffix})`,
          GUEST_COMPONENT,
        );
    const kept = {
      [GUEST_COMPONENT]: {
        ...(own[GUEST_COMPONENT] as object),
        // Absent, not false, on a scene that shows its guests. Behind everything for a page that predates audioOnly.
        audioOnly: heardOnly || undefined,
        zIndex: heardOnly ? -1 : undefined,
      },
      [BUILT_IN]: own[BUILT_IN],
    };
    const {
      [GUEST_COMPONENT]: _guest,
      [BUILT_IN]: _built,
      ...look
    } = carried && components.length ? metadataOf(carried) : {};
    return (await library.scene.update({
      where: { id: scene.id },
      data: {
        layoutId: layout.id,
        chyronText: components.length ? (carried?.chyronText ?? null) : null,
        externalSourceId: components.length
          ? (carried?.externalSourceId ?? null)
          : null,
        metadata: JSON.stringify({ ...look, ...kept }),
      },
      include: { layout: true },
    })) as SceneRow;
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
    const layout = await this.layoutFor(library, name, GUEST_COMPONENT);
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
