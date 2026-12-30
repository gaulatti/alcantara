import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import {
  PlayoutLease,
  startWhenActive,
} from '../playout/playout-lease.service';
import { isDeployCandidate } from '../config/deploy-candidate';
import { PrismaService } from '../prisma.service';
import { RadioMonitorService } from '../radio/radio-monitor.service';
import {
  SongExecutionEngine,
  type SongOnAir,
} from '../radio/song-execution.engine';
import { FlightService } from './flight.service';
import type { FlightCue } from './flight.types';
import { validProgramId } from './program-id';
import { ProgramService, type PreparedTake } from './program.service';
import { RecipesService } from './recipes.service';

/** How often each simulcast is compared with its radio. */
const TICK_MS = 250;
/**
 * How long after the radio starts a song its picture follows. The page plays the radio this far behind, so that a drop of
 * the feed is not heard (`FEED_RESERVE_S` in the frontend's liveMp3Feed.ts): the two change together.
 */
export const PICTURE_DELAY_MS = 5000;
/** A gap between two songs shorter than this (a jingle, a handoff) keeps the picture of the song that ended. */
export const SONG_GAP_MS = 5000;
/** How long after a start the radio may still be reading what Palazzo plays, so no song is not yet silence. */
const START_GRACE_MS = 20_000;
/** How long after a take its scene's transition may still show the scene before it, so that one is not re-pointed. */
export const SETTLE_MS = 5000;
/** How long after a picture could not be made ready it is tried again. */
const PREPARE_RETRY_MS = 10_000;

export interface SimulcastConfig {
  enabled: boolean;
  radioProgramId: string | null;
  recipeId: number | null;
}

/** What the television page needs: which radio it carries, and the song that radio has on. */
export interface SimulcastLive {
  radioProgramId: string | null;
  track: { title: string; artist: string; coverUrl: string } | null;
}

/** Scene cues due at a time, with the take they end in once it is ready. */
interface Picture {
  cues: FlightCue[];
  at: number;
  take: PreparedTake | null;
}

interface SongCues {
  bumper: FlightCue[];
  holdMs: number;
  slideshow: FlightCue[];
  bumperSceneId: number | null;
}

interface Attached {
  programId: string;
  radioProgramId: string;
  recipeId: number | null;
  /** The radio playback whose picture is on, or was on when the last process ended. */
  cuedPlaybackId: string | null;
  track: SimulcastLive['track'];
  /** The slideshow still to come for the song on, after its bumper. */
  slideshow: Picture | null;
  /** The bumper of the song the radio announced, made ready while the song before it is on. */
  next: { songId: number; cues: SongCues; bumper: Picture } | null;
  /** When the next picture may be made ready: after the last take settled, or a failure's retry. */
  prepareAt: number;
  /** The picture being made ready, and the count that a song start moves so it is dropped. */
  preparing: Promise<void> | null;
  generation: number;
  silentSince: number | null;
  busy: boolean;
  /** The scene that was on Program when the simulcast was switched on: switching it off returns there. */
  sceneBefore: number | null;
}

const OFF: SimulcastConfig = {
  enabled: false,
  radioProgramId: null,
  recipeId: null,
};

/**
 * Owner, 2026-12-24: a television program attached to a radio. While its simulcast is on, the radio commands: each song
 * the radio plays cues the recipe's bumper and then its slideshow on the television program, until the song is over, and
 * the television page plays the radio's audio, bumpers included, in place of its own.
 *
 * The state of the radio is compared four times a second, not followed event by event, so a missed event, a reconnect or a
 * restart of either side corrects itself.
 *
 * The next picture is made ready before it is due: the slideshow during the bumper, and the next song's bumper during
 * the slideshow, from the song the radio announced. A song start then changes the picture with its title, from memory;
 * a database that answers slowly delays only the saving of it.
 */
@Injectable()
export class SimulcastService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(SimulcastService.name);
  private readonly attached = new Map<string, Attached>();
  private timer: NodeJS.Timeout | null = null;
  /** False on an instance that does not run the simulcasts (a standby, a deploy candidate): it answers from the table. */
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: SongExecutionEngine,
    private readonly programs: ProgramService,
    private readonly flights: FlightService,
    private readonly recipes: RecipesService,
    private readonly monitor: RadioMonitorService,
    @Optional() private readonly lease?: PlayoutLease,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (isDeployCandidate()) return;
    // Starting a rundown is one click too: the simulcast turns itself off first, keeping its radio and recipe for
    // the way back, instead of refusing the start until the operator finds the switch.
    this.flights.refuseStartWhen(async (programId) => {
      const simulcast = this.attached.get(programId);
      if (!simulcast) return;
      await this.put(programId, {
        enabled: false,
        radioProgramId: simulcast.radioProgramId,
        recipeId: simulcast.recipeId,
      });
    });
    await startWhenActive(this.lease, () => this.start());
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async start(): Promise<void> {
    const rows = await this.prisma.programSimulcast.findMany({
      where: { enabled: true },
    });
    for (const row of rows)
      this.attach(row).silentSince = Date.now() + START_GRACE_MS;
    this.running = true;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  async get(programId: string): Promise<SimulcastConfig> {
    const row = await this.prisma.programSimulcast.findUnique({
      where: { programId: normalized(programId) },
      select: { enabled: true, radioProgramId: true, recipeId: true },
    });
    return row ?? { ...OFF };
  }

  /** Attaches the program to a radio and turns its simulcast on or off: `{ enabled, radioProgramId, recipeId }`. */
  async put(programId: string, input: unknown): Promise<SimulcastConfig> {
    const id = normalized(programId);
    const { enabled, radioProgramId, recipeId } = parse(input);
    const states = await this.prisma.programState.findMany({
      where: { programId: { in: [id, radioProgramId] } },
      select: { id: true, programId: true, type: true },
    });
    const television = states.find((state) => state.programId === id);
    const radio = states.find((state) => state.programId === radioProgramId);
    if (!television) throw new NotFoundException('Program not found');
    if (television.type === 'radio')
      throw new BadRequestException('A radio program has no picture');
    if (!radio || radio.programId === id || radio.type === 'tv')
      throw new BadRequestException('radioProgramId must be a radio program');
    if (recipeId !== null) {
      const recipe = await this.prisma.rundownRecipe.findFirst({
        where: { id: recipeId, programStateId: television.id },
        select: { id: true },
      });
      if (!recipe)
        throw new BadRequestException(
          'recipeId is not a recipe of the program',
        );
    } else if (enabled)
      throw new BadRequestException(
        'Choose the recipe whose bumper and slideshow each song cues',
      );
    if (enabled) {
      const running = await this.prisma.flightSequence.findFirst({
        where: { programStateId: television.id, isRunning: true },
        select: { name: true },
      });
      // Going back to the radio is one click: a rundown still running is stopped here (its song with it), instead
      // of the switch being refused until the operator finds the rundown and stops it.
      if (running) await this.flights.stop(id);
    }
    const data = { enabled, radioProgramId, recipeId, cuedPlaybackId: null };
    await this.prisma.programSimulcast.upsert({
      where: { programId: id },
      create: { programId: id, ...data },
      update: data,
    });
    const before = this.attached.get(id);
    if (enabled) {
      // What the operator had on Program, kept across a second "on" and never one of the simulcast's own pictures.
      const sceneBefore =
        before?.sceneBefore ?? (await this.sceneOutside(id, recipeId));
      this.attach({ programId: id, ...data }).sceneBefore = sceneBefore;
      // The radio decides what plays now: a song of the program's own is over.
      if (this.engine.getSongOnAir(id))
        await this.programs.takeProgramSongOffAir(id);
      await this.tick();
    } else if (before) {
      this.attached.delete(id);
      before.generation += 1;
      await this.leave(before, true);
    }
    this.announce(id);
    return { enabled, radioProgramId, recipeId };
  }

  /**
   * What the television page shows and plays; nothing attached reads as no radio. An instance that does not run the
   * simulcasts still names the radio, so a page that asks it during a deploy keeps the radio's audio.
   */
  async live(programId: string): Promise<SimulcastLive> {
    const id = normalized(programId);
    if (this.running || this.attached.has(id)) return this.current(id);
    const row = await this.prisma.programSimulcast.findUnique({
      where: { programId: id },
      select: { enabled: true, radioProgramId: true },
    });
    return {
      radioProgramId: row?.enabled ? row.radioProgramId : null,
      track: null,
    };
  }

  private current(programId: string): SimulcastLive {
    const simulcast = this.attached.get(programId);
    return {
      radioProgramId: simulcast?.radioProgramId ?? null,
      track: simulcast?.track ?? null,
    };
  }

  /**
   * A listen-only grant of the radio's program audio, for the page of a program that simulcasts it. A page that keeps a
   * reserve asks for the feed's opening burst too: it goes on from there after a drop.
   */
  async audio(programId: string, burst = false) {
    const { radioProgramId } = await this.live(programId);
    if (!radioProgramId)
      throw new ConflictException('This program does not simulcast a radio');
    return this.monitor.issue(radioProgramId, { skipBurst: !burst });
  }

  private attach(row: {
    programId: string;
    radioProgramId: string;
    recipeId: number | null;
    cuedPlaybackId: string | null;
  }): Attached {
    const simulcast: Attached = {
      programId: row.programId,
      radioProgramId: row.radioProgramId,
      recipeId: row.recipeId,
      cuedPlaybackId: row.cuedPlaybackId,
      track: null,
      slideshow: null,
      next: null,
      prepareAt: 0,
      preparing: null,
      generation: 0,
      silentSince: null,
      busy: false,
      sceneBefore: null,
    };
    this.attached.set(row.programId, simulcast);
    return simulcast;
  }

  async tick(now = Date.now()): Promise<void> {
    await Promise.all(
      [...this.attached.values()].map((simulcast) =>
        this.follow(simulcast, now),
      ),
    );
  }

  private async follow(simulcast: Attached, now: number): Promise<void> {
    if (simulcast.busy) return;
    simulcast.busy = true;
    try {
      const song = this.engine.getSongOnAir(simulcast.radioProgramId);
      if (!song) await this.songIsOver(simulcast, now);
      else if (song.playbackId === simulcast.cuedPlaybackId)
        await this.songGoesOn(simulcast, song, now);
      else if (song.heard && now - song.startedAt >= PICTURE_DELAY_MS)
        await this.songStarts(simulcast, song, now);
    } catch (error) {
      this.logger.warn(
        `Simulcast of ${simulcast.radioProgramId} on ${simulcast.programId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      simulcast.busy = false;
    }
  }

  private async songStarts(
    simulcast: Attached,
    song: SongOnAir,
    now: number,
  ): Promise<void> {
    const { next, preparing } = simulcast;
    simulcast.cuedPlaybackId = song.playbackId;
    simulcast.silentSince = null;
    simulcast.slideshow = null;
    simulcast.next = null;
    simulcast.prepareAt = now + SETTLE_MS;
    simulcast.generation += 1;
    simulcast.track = trackOf(song);
    this.announce(simulcast.programId);
    const ready = next !== null && next.songId === song.songId ? next : null;
    if (ready) {
      simulcast.slideshow = {
        cues: ready.cues.slideshow,
        at: now + ready.cues.holdMs,
        take: null,
      };
      try {
        if (!this.isReady(ready.bumper)) await preparing;
        await this.show(simulcast, ready.bumper);
      } finally {
        await this.remember(simulcast, song);
      }
      return;
    }
    // What was being made ready for another song must not be written over this one's.
    await preparing;
    await this.remember(simulcast, song);
    const { bumper, holdMs, slideshow } = await this.cues(simulcast, song);
    // Set before the bumper is taken: a bumper that fails still leads to the slideshow.
    simulcast.slideshow = {
      cues: slideshow,
      at: now + (bumper.length ? holdMs : 0),
      take: null,
    };
    await this.run(simulcast, bumper);
    if (!bumper.length) await this.songGoesOn(simulcast, song, now);
  }

  /** Stores which song's picture is on, for the process that takes over. */
  private async remember(simulcast: Attached, song: SongOnAir): Promise<void> {
    await this.prisma.programSimulcast.updateMany({
      where: { programId: simulcast.programId },
      data: { cuedPlaybackId: song.playbackId },
    });
  }

  private async songGoesOn(
    simulcast: Attached,
    song: SongOnAir,
    now: number,
  ): Promise<void> {
    simulcast.silentSince = null;
    if (!simulcast.track) {
      // This process took over in the middle of the song: its bumper may be what is on.
      simulcast.track = trackOf(song);
      simulcast.prepareAt = now + SETTLE_MS;
      this.announce(simulcast.programId);
      const { bumperSceneId, holdMs, slideshow } = await this.cues(
        simulcast,
        song,
      );
      if ((await this.sceneOnAir(simulcast.programId)) === bumperSceneId)
        simulcast.slideshow = { cues: slideshow, at: now + holdMs, take: null };
    }
    const next = simulcast.slideshow;
    if (!next || now < next.at) return this.makeReady(simulcast, now);
    await simulcast.preparing;
    simulcast.slideshow = null;
    simulcast.prepareAt = now + SETTLE_MS;
    await this.show(simulcast, next);
  }

  /** Starts making the next picture ready, and never holds the tick for it. */
  private makeReady(simulcast: Attached, now: number): void {
    if (simulcast.preparing || now < simulcast.prepareAt) return;
    const { slideshow, generation } = simulcast;
    const current = () => simulcast.generation === generation;
    let work: (() => Promise<void>) | null = null;
    if (slideshow) {
      if (!this.isReady(slideshow))
        work = async () => {
          const take = await this.prepare(simulcast, slideshow.cues, current);
          if (current()) slideshow.take = take;
        };
    } else {
      const songId = this.engine.getOnAirView(
        simulcast.radioProgramId,
      ).nextSongId;
      const { next } = simulcast;
      if (
        songId !== null &&
        (next?.songId !== songId || !this.isReady(next.bumper))
      )
        work = async () => {
          const cues =
            next?.songId === songId
              ? next.cues
              : await this.cues(simulcast, { songId });
          // A recipe with no bumper goes straight to the slideshow scene, which is on.
          if (!cues.bumper.length || !current()) return;
          const take = await this.prepare(simulcast, cues.bumper, current);
          if (current())
            simulcast.next = {
              songId,
              cues,
              bumper: { cues: cues.bumper, at: 0, take },
            };
        };
    }
    if (!work) return;
    // Counted from the start, so a picture that cannot be made ready is not tried on every tick.
    simulcast.prepareAt = now + PREPARE_RETRY_MS;
    simulcast.preparing = work()
      .catch((error: unknown) =>
        this.logger.warn(
          `Simulcast of ${simulcast.radioProgramId} on ${simulcast.programId}: the next picture is not ready: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        simulcast.preparing = null;
      });
  }

  /** Points an off-air scene at its song and reads its take. Null when that scene is on air: it is not touched. */
  private async prepare(
    simulcast: Attached,
    cues: FlightCue[],
    current: () => boolean,
  ): Promise<PreparedTake | null> {
    const scene = cues.find((cue) => cue.kind === 'scene');
    if (typeof scene?.sceneId !== 'number') return null;
    if ((await this.sceneOnAir(simulcast.programId)) === scene.sceneId)
      return null;
    if (!current()) return null;
    await this.run(
      simulcast,
      cues.filter((cue) => cue.kind === 'sceneUpdate'),
    );
    return this.programs.prepareTake(
      simulcast.programId,
      scene.sceneId,
      scene.transitionId ?? null,
    );
  }

  private isReady(picture: Picture): boolean {
    return picture.take !== null && this.programs.isTakeCurrent(picture.take);
  }

  /** Takes a picture at once when it is ready, else cue by cue. */
  private async show(simulcast: Attached, picture: Picture): Promise<void> {
    if (picture.take && this.isReady(picture))
      await this.programs.takePrepared(picture.take);
    else await this.run(simulcast, picture.cues);
  }

  private async songIsOver(simulcast: Attached, now: number): Promise<void> {
    if (simulcast.cuedPlaybackId === null) return;
    simulcast.silentSince ??= now;
    if (now - simulcast.silentSince < SONG_GAP_MS) return;
    simulcast.cuedPlaybackId = null;
    simulcast.silentSince = null;
    simulcast.slideshow = null;
    simulcast.next = null;
    simulcast.generation += 1;
    simulcast.track = null;
    this.announce(simulcast.programId);
    await this.leave(simulcast);
  }

  /** The scene on Program, unless it is one of the recipe's own (its bumper, slideshow or return). */
  private async sceneOutside(
    programId: string,
    recipeId: number | null,
  ): Promise<number | null> {
    const onAir = await this.sceneOnAir(programId);
    if (onAir === null || recipeId === null) return onAir;
    const recipe = await this.prisma.rundownRecipe.findUnique({
      where: { id: recipeId },
    });
    return recipe &&
      [
        recipe.bumperSceneId,
        recipe.slideshowSceneId,
        recipe.returnSceneId,
      ].includes(onAir)
      ? null
      : onAir;
  }

  /**
   * Takes the recipe's return scene, only over the simulcast's own pictures: a scene an operator took stays. When
   * the simulcast is switched off (`off`) it goes back to the scene that was on before it was switched on, when
   * that is known and still on the program, and it leaves the return scene too.
   */
  private async leave(simulcast: Attached, off = false): Promise<void> {
    if (simulcast.recipeId === null) return;
    const recipe = await this.prisma.rundownRecipe.findUnique({
      where: { id: simulcast.recipeId },
    });
    if (!recipe) return;
    const onAir = await this.sceneOnAir(simulcast.programId);
    const own = [recipe.bumperSceneId, recipe.slideshowSceneId];
    if (off) own.push(recipe.returnSceneId);
    if (onAir === null || !own.includes(onAir)) return;
    const before = off ? simulcast.sceneBefore : null;
    const assigned =
      before === null
        ? null
        : await this.prisma.programScene.findFirst({
            where: {
              sceneId: before,
              programState: { programId: simulcast.programId },
            },
            select: { sceneId: true },
          });
    const sceneId = assigned?.sceneId ?? recipe.returnSceneId;
    if (!sceneId || sceneId === onAir) return;
    await this.run(simulcast, [
      {
        id: 'simulcast.back',
        kind: 'scene',
        sceneId,
        transitionId: recipe.transitionId,
      },
    ]);
  }

  /** The recipe's scene cues for a song, split at its hold: the bumper before it, the slideshow after it. */
  private async cues(
    simulcast: Attached,
    song: SongOnAir | { songId: number },
  ): Promise<SongCues> {
    if (simulcast.recipeId === null)
      throw new Error('its recipe was deleted: no scene is cued');
    const songId =
      song.songId ?? (await this.songIdOf(simulcast, song as SongOnAir));
    const { items } = await this.recipes.expand(
      simulcast.programId,
      simulcast.recipeId,
      {
        params:
          songId !== null ? { songId } : { artist: (song as SongOnAir).artist },
      },
    );
    const step = (cue: FlightCue) =>
      (cue as { recipeUse?: { step?: string } }).recipeUse?.step;
    const only = (...steps: string[]) =>
      items.filter((cue) => steps.includes(step(cue) ?? ''));
    const bumper = only('bumperPoint', 'bumper');
    return {
      bumper,
      holdMs: only('hold')[0]?.durationMs ?? 0,
      slideshow: only('slideshowPoint', 'slideshow'),
      bumperSceneId: only('bumper')[0]?.sceneId ?? null,
    };
  }

  /** The catalog song of a playback Palazzo reported by its file alone. */
  private async songIdOf(
    simulcast: Attached,
    song: SongOnAir,
  ): Promise<number | null> {
    if (!song.audioUrl) return null;
    const db = await this.flights.programSongDb(
      'recipe',
      simulcast.radioProgramId,
    );
    const row = await db?.song.findFirst({
      where: { audioUrl: song.audioUrl },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  private async run(simulcast: Attached, cues: FlightCue[]): Promise<void> {
    for (const cue of cues)
      await this.flights.runSceneCue(simulcast.programId, cue);
  }

  private async sceneOnAir(programId: string): Promise<number | null> {
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      select: { activeSceneId: true },
    });
    return state?.activeSceneId ?? null;
  }

  private announce(programId: string): void {
    this.programs.broadcastUpdate(programId, {
      type: 'simulcast_update',
      programId,
      simulcast: this.current(programId),
    });
  }
}

function trackOf(song: SongOnAir): SimulcastLive['track'] {
  return { title: song.title, artist: song.artist, coverUrl: song.coverUrl };
}

function normalized(programId: string): string {
  const id = validProgramId(programId);
  if (!id) throw new BadRequestException('programId is not valid');
  return id;
}

function parse(input: unknown): {
  enabled: boolean;
  radioProgramId: string;
  recipeId: number | null;
} {
  const body = (
    typeof input === 'object' && input !== null ? input : {}
  ) as Record<string, unknown>;
  const { enabled, radioProgramId, recipeId = null } = body;
  if (typeof enabled !== 'boolean')
    throw new BadRequestException('enabled must be true or false');
  if (typeof radioProgramId !== 'string' || !radioProgramId.trim())
    throw new BadRequestException('radioProgramId must be a radio program');
  if (recipeId !== null && !Number.isInteger(recipeId))
    throw new BadRequestException('recipeId must be a recipe id or null');
  return {
    enabled,
    radioProgramId: radioProgramId.trim(),
    recipeId: recipeId as number | null,
  };
}
