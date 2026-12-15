import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Subscription } from 'rxjs';
import { PompeiiService } from '../auth/pompeii.service';
import { PrismaService } from '../prisma.service';
import { forTeam } from '../tenancy/scoped-prisma';
import { SongExecutionEngine } from '../radio/song-execution.engine';
import {
  RadioMetricsService,
  type AsRunScopePath,
} from '../radio/radio-metrics.service';
import {
  AS_RUN_ACTOR_VIAS,
  AS_RUN_END_REASONS,
  AS_RUN_UNCOUNTED_END_REASONS,
  AS_RUN_UNENDED_BEFORE_BOOT_MS,
  AS_RUN_UNENDED_LOOKBACK_MS,
  AS_RUN_SHORT_INFERRED_PLAY_MS,
  type AsRunExportQuery,
  type AsRunInferredFilter,
  type AsRunListedRecord,
  type AsRunPerformance,
  type AsRunReviewFlag,
  type AsRunTrackEvent,
} from './as-run.types';
import { readProgramTeam } from '../tenancy/program-team';
import { normalizeIsrc } from '../media-analysis/ffmpeg-audio.analyzer';

const INFERRED_FILTERS: readonly string[] = ['include', 'only', 'exclude'];

type AsRunRecordRow = Prisma.AsRunRecordGetPayload<object>;

/** Rows read per query by the export and the royalty summary (#237). */
export const AS_RUN_PAGE_SIZE = 1000;
/** The export window when the request names no `from` (#237). */
export const AS_RUN_EXPORT_DEFAULT_DAYS = 31;

/** Waits before each retry of a failed play record (#256): 3 retries, 1.75 s in all. */
export const AS_RUN_RECORD_BACKOFF_MS: readonly number[] = [250, 500, 1000];

export function escapeCsvField(
  value: string | number | boolean | Date | null | undefined,
): string {
  if (value === null || value === undefined) return '';
  const str =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'string'
        ? value
        : `${value}`;
  if (
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

@Injectable()
export class AsRunService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AsRunService.name);
  /** When this process started: open plays far older than this are history (#241). */
  private readonly bootedAt = Date.now();
  private subscription?: Subscription;
  private readonly recordChains = new Map<string, Promise<void>>();
  private readonly refused = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly pompeii: PompeiiService,
    @Optional() private readonly engine?: SongExecutionEngine,
    @Optional() private readonly radioMetrics?: RadioMetricsService,
  ) {}

  /**
   * The songs and media assets a program's as-run may read (gaulatti/alcantara#122): its team's, all of them when no
   * station team is configured, and none (`null`, counted) when the program has no team.
   */
  private async teamDb(
    path: AsRunScopePath,
    programId: string,
  ): Promise<PrismaService | null> {
    if (this.pompeii.teamId === 0) return this.prisma;
    const teamId = await readProgramTeam(this.prisma, programId);
    if (teamId && teamId > 0) {
      return forTeam(this.prisma, teamId) as unknown as PrismaService;
    }
    this.radioMetrics?.recordAsRunScopeRefusal(path);
    const key = `${path}|${programId}`;
    if (!this.refused.has(key)) {
      this.refused.add(key);
      this.logger.warn(
        `Program ${programId} has no team; as-run ${path} reads no songs or media assets`,
      );
    }
    return null;
  }

  onModuleInit(): void {
    const engine = this.engine;
    if (engine && 'trackEvents$' in engine) {
      const trackEvents$ = (engine as { trackEvents$?: unknown }).trackEvents$;
      if (
        trackEvents$ &&
        typeof (trackEvents$ as { subscribe?: unknown }).subscribe ===
          'function'
      ) {
        this.subscription = (
          trackEvents$ as {
            subscribe: (observer: {
              next: (event: AsRunTrackEvent) => void;
              error: (err: unknown) => void;
            }) => Subscription;
          }
        ).subscribe({
          next: (event: AsRunTrackEvent) => {
            this.enqueueTrackEvent(event);
          },
          error: (err: unknown) => {
            this.logger.error(`Error in trackEvents$ stream: ${String(err)}`);
          },
        });
      }
    }
  }

  /**
   * Records one engine event, in arrival order per program (#256). A failing
   * write is retried with a short bounded backoff; the writes are idempotent on
   * (programId, playbackRequestId, state), so a retry never duplicates a row.
   * The total wait is bounded, so a later event on the program is delayed by at
   * most AS_RUN_RECORD_BACKOFF_MS in sum, never reordered.
   */
  private enqueueTrackEvent(event: AsRunTrackEvent): void {
    const key = String(event.programId);
    const previous = this.recordChains.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.recordWithRetry(event));
    this.recordChains.set(key, next);
    void next.finally(() => {
      if (this.recordChains.get(key) === next) this.recordChains.delete(key);
    });
  }

  private async recordWithRetry(event: AsRunTrackEvent): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.handleTrackEvent(event);
        return;
      } catch (error) {
        const delay = AS_RUN_RECORD_BACKOFF_MS[attempt];
        if (delay === undefined) {
          this.logger.warn(
            `Failed to record a ${event.type === 'track.started' ? 'started' : 'ended'} as-run state after ${attempt + 1} attempts (${error instanceof Error ? error.name : typeof error})`,
          );
          this.radioMetrics?.recordRadioLogResult('record-failed');
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  onModuleDestroy(): void {
    if (this.subscription) {
      this.subscription.unsubscribe();
    }
  }

  async handleTrackEvent(event: AsRunTrackEvent) {
    if (
      !event ||
      typeof event.programId !== 'string' ||
      !event.programId ||
      (event.type !== 'track.started' && event.type !== 'track.ended')
    ) {
      return null;
    }

    const state = event.type === 'track.started' ? 'started' : 'ended';
    const at =
      event.at instanceof Date && !Number.isNaN(event.at.getTime())
        ? event.at
        : new Date(event.at);
    const playbackRequestId =
      typeof event.playbackRequestId === 'string' && event.playbackRequestId
        ? event.playbackRequestId
        : null;
    const isInstant = event.isInstant === true;
    let durationSeconds =
      isInstant &&
      typeof event.durationSeconds === 'number' &&
      Number.isFinite(event.durationSeconds)
        ? event.durationSeconds
        : null;
    let durationSource = durationSeconds !== null ? 'palazzo' : null;
    if (
      isInstant &&
      state === 'ended' &&
      durationSeconds === null &&
      playbackRequestId
    ) {
      const started = await this.prisma.asRunRecord.findFirst({
        where: {
          programId: event.programId,
          playbackRequestId,
          state: 'started',
          isInstant: true,
        },
        select: { at: true },
      });
      if (started && at.getTime() >= started.at.getTime()) {
        durationSeconds = (at.getTime() - started.at.getTime()) / 1000;
        durationSource = 'interval';
      }
    }

    // One record per play and state: a late real end after an inferred one
    // (or any repeated event) must not become a second performance.
    if (playbackRequestId) {
      const existing = await this.prisma.asRunRecord.findFirst({
        where: { programId: event.programId, playbackRequestId, state },
        select: { id: true },
      });
      if (existing) return null;
    }

    const { songId, assetId } = await this.resolveSongAndAsset(event);
    // A start is inferred only when the engine adopted the play from a
    // snapshot (#174); an end when the engine inferred it.
    const inferred = event.inferred === true;
    const endReason =
      state === 'ended' &&
      typeof event.endReason === 'string' &&
      AS_RUN_END_REASONS.includes(event.endReason)
        ? event.endReason
        : null;
    // Attribution is stored only when the engine named a known channel; an
    // automatic transition carries none and keeps all three columns NULL.
    const actorVia =
      typeof event.actorVia === 'string' &&
      AS_RUN_ACTOR_VIAS.includes(event.actorVia)
        ? event.actorVia
        : null;
    const actor = actorVia
      ? {
          actorVia,
          actorPrincipalId:
            typeof event.actorPrincipalId === 'string' && event.actorPrincipalId
              ? event.actorPrincipalId
              : null,
          actorClient:
            typeof event.actorClient === 'string' && event.actorClient
              ? event.actorClient
              : null,
        }
      : {};
    // Inferred ends and ends the engine caused are flagged, never dropped.
    const reviewFlag =
      state === 'ended' && (inferred || endReason)
        ? await this.inferredReviewFlag(event.programId, playbackRequestId, at)
        : null;

    const record = await this.prisma.asRunRecord
      .create({
        data: {
          programId: event.programId,
          songId,
          assetId,
          state,
          at,
          playbackRequestId,
          ...(isInstant
            ? {
                isInstant: true,
                kind: event.kind ?? null,
                durationSeconds,
                durationSource,
              }
            : {}),
          inferred,
          reviewFlag,
          // Omitted rather than null when absent: the column defaults to NULL.
          ...(endReason ? { endReason } : {}),
          ...actor,
        },
      })
      .catch((error: unknown) => {
        // A concurrent write recorded this play and state first.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          return null;
        }
        throw error;
      });
    if (!record) return null;

    if (state === 'ended') {
      this.radioMetrics?.recordRadioLogResult('completed');
      // #241: closing an earlier unended play never fails the real end, nor the
      // engine's handling of it. A failure is logged by its class and counted.
      if (playbackRequestId && !isInstant)
        await this.closeUnendedEarlierPlays(
          event.programId,
          playbackRequestId,
        ).catch((error: unknown) => {
          this.logger.error(
            `Closing unended as-run plays on ${event.programId} failed (${error instanceof Error ? error.name : typeof error})`,
          );
          this.radioMetrics?.recordRadioLogResult('unended-close-failed');
        });
    }

    return record;
  }

  /**
   * gaulatti/alcantara#241: a play whose end never arrived (it ended while the
   * backend was down, so its track.ended was never delivered) stays open. Once a
   * later play of the program has ended, every earlier play still open must
   * have ended by the time the next play started: it gets one inferred end
   * there, flagged `unended`. Safe under a crossfade, where the next song
   * starts under the end of the current one, because the current one always
   * ends before the next one does.
   */
  async closeUnendedEarlierPlays(
    programId: string,
    endedPlaybackRequestId: string,
  ): Promise<number> {
    const endedStart = await this.prisma.asRunRecord.findFirst({
      where: {
        programId,
        playbackRequestId: endedPlaybackRequestId,
        state: 'started',
      },
      select: { at: true },
    });
    if (!endedStart) return 0;
    const earlierStarts = await this.prisma.asRunRecord.findMany({
      where: {
        programId,
        state: 'started',
        // Instants overlap songs; they neither need song cleanup nor bound it.
        isInstant: false,
        playbackRequestId: { not: null },
        at: {
          lt: endedStart.at,
          gte: new Date(
            Math.max(
              endedStart.at.getTime() - AS_RUN_UNENDED_LOOKBACK_MS,
              this.bootedAt - AS_RUN_UNENDED_BEFORE_BOOT_MS,
            ),
          ),
        },
      },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
    });
    if (!earlierStarts.length) return 0;
    const ids = earlierStarts.map((row) => row.playbackRequestId as string);
    const ended = new Set(
      (
        await this.prisma.asRunRecord.findMany({
          where: { programId, state: 'ended', playbackRequestId: { in: ids } },
          select: { playbackRequestId: true },
        })
      ).map((row) => row.playbackRequestId),
    );
    let closed = 0;
    for (const [index, open] of earlierStarts.entries()) {
      if (ended.has(open.playbackRequestId)) continue;
      // It ended no later than the next play's start: the next earlier start,
      // or the start of the play that has just ended.
      const nextStart = earlierStarts[index + 1]?.at ?? endedStart.at;
      const created = await this.prisma.asRunRecord
        .create({
          data: {
            programId,
            songId: open.songId,
            assetId: open.assetId,
            state: 'ended',
            at: nextStart,
            playbackRequestId: open.playbackRequestId,
            inferred: true,
            reviewFlag: 'unended',
          },
        })
        .catch((error: unknown) => {
          // Its real end, or another close, was recorded first.
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002'
          ) {
            return null;
          }
          throw error;
        });
      if (!created) continue;
      closed += 1;
      this.radioMetrics?.recordRadioLogResult('unended-closed');
      this.logger.warn(
        `As-run play ${open.id} on ${programId} never received its end; closed at the next play's start (unended)`,
      );
    }
    return closed;
  }

  /**
   * Flags an inferred or engine-caused end for review when its start is
   * unknown or it closes a play shorter than AS_RUN_SHORT_INFERRED_PLAY_MS.
   * The play still counts.
   */
  async inferredReviewFlag(
    programId: string,
    playbackRequestId: string | null,
    at: Date,
  ): Promise<AsRunReviewFlag | null> {
    if (!playbackRequestId) return 'no-start';
    const started = await this.prisma.asRunRecord.findFirst({
      where: { programId, playbackRequestId, state: 'started' },
      select: { at: true },
    });
    if (!started) return 'no-start';
    return at.getTime() - started.at.getTime() < AS_RUN_SHORT_INFERRED_PLAY_MS
      ? 'short'
      : null;
  }

  async record(data: {
    programId: string;
    songId?: number | null;
    assetId?: string | null;
    state: string;
    at: Date;
  }) {
    const record = await this.prisma.asRunRecord.create({
      data: {
        programId: data.programId,
        songId:
          typeof data.songId === 'number' && Number.isInteger(data.songId)
            ? data.songId
            : null,
        assetId:
          typeof data.assetId === 'string' && data.assetId
            ? data.assetId
            : null,
        state: data.state,
        at: data.at instanceof Date ? data.at : new Date(data.at),
      },
    });

    if (data.state === 'ended') {
      this.radioMetrics?.recordRadioLogResult('completed');
    }

    return record;
  }

  async resolveSongAndAsset(event: AsRunTrackEvent): Promise<{
    songId: number | null;
    assetId: string | null;
  }> {
    const db = await this.teamDb('attribute', event.programId);
    // The engine knows which song it commanded for this playback; two songs can share an audio address.
    const commanded = event.playbackRequestId
      ? this.engine?.songIdForPlayback?.(
          event.programId,
          event.playbackRequestId,
        )
      : null;
    if (commanded && db) {
      const song = await db.song.findUnique({
        where: { id: commanded },
        select: { id: true, assetId: true },
      });
      if (song) return { songId: song.id, assetId: song.assetId };
    }

    if (event.url) {
      const songByUrl = db
        ? await db.song.findFirst({
            where: { audioUrl: event.url },
            select: { id: true, assetId: true },
          })
        : null;
      if (songByUrl) {
        return { songId: songByUrl.id, assetId: songByUrl.assetId };
      }

      const assetByUrl = db
        ? await db.mediaAsset.findFirst({
            where: { sourceUrl: event.url },
            select: { id: true },
          })
        : null;
      if (assetByUrl) {
        return { songId: null, assetId: assetByUrl.id };
      }
    }

    if (event.title && event.artist && db) {
      const songByMetadata = await db.song.findFirst({
        where: { title: event.title, artist: event.artist },
        select: { id: true, assetId: true },
      });
      if (songByMetadata) {
        return { songId: songByMetadata.id, assetId: songByMetadata.assetId };
      }
    }

    return { songId: null, assetId: null };
  }

  /**
   * The window an export reads: the request's dates, and without `from` the
   * AS_RUN_EXPORT_DEFAULT_DAYS before `to` (or now), so an export is never
   * unbounded (#237). export() and countExportRows() share it.
   */
  exportWindow(query: AsRunExportQuery): { from: Date; to?: Date } {
    const { from, to } = this.parseExportDates(query);
    return {
      from:
        from ??
        new Date(
          (to ?? new Date()).getTime() -
            AS_RUN_EXPORT_DEFAULT_DAYS * 24 * 60 * 60 * 1000,
        ),
      to,
    };
  }

  parseExportDates(query: AsRunExportQuery): { from?: Date; to?: Date } {
    let from: Date | undefined;
    let to: Date | undefined;

    if (query.from !== undefined) {
      const parsedFrom = Date.parse(query.from);
      if (Number.isNaN(parsedFrom)) {
        throw new BadRequestException('Invalid from date');
      }
      from = new Date(parsedFrom);
    }

    if (query.to !== undefined) {
      const parsedTo = Date.parse(query.to);
      if (Number.isNaN(parsedTo)) {
        throw new BadRequestException('Invalid to date');
      }
      to = new Date(parsedTo);
    }

    return { from, to };
  }

  async export(programId: string, query: AsRunExportQuery): Promise<string> {
    const rawFormat = (query.format || 'csv').toLowerCase();
    if (rawFormat !== 'csv' && rawFormat !== 'soundexchange') {
      throw new BadRequestException('format must be csv or soundexchange');
    }

    const { from, to } = this.exportWindow(query);

    if (rawFormat === 'csv') {
      if (query.inferred !== undefined) {
        throw new BadRequestException(
          'inferred applies only to format=soundexchange',
        );
      }
      return this.exportCsv(programId, from, to);
    }

    const inferred = (query.inferred ?? 'include').toLowerCase();
    if (!INFERRED_FILTERS.includes(inferred)) {
      throw new BadRequestException(
        'inferred must be include, only or exclude',
      );
    }

    return this.exportSoundExchange(
      programId,
      from,
      to,
      inferred as AsRunInferredFilter,
    );
  }

  /**
   * How many log rows an export of this window reads, for a caller that caps
   * the window (the MCP capability). Counted with the filters the export
   * applies: every record for csv, the ended records of the inferred filter
   * for soundexchange. Reads the same query as export() and refuses a bad date.
   */
  async countExportRows(
    programId: string,
    query: AsRunExportQuery,
  ): Promise<number> {
    const { from, to } = this.exportWindow(query);
    const atFilter: { gte?: Date; lte?: Date } = {};
    if (from) atFilter.gte = from;
    if (to) atFilter.lte = to;
    const soundExchange = (query.format || 'csv').toLowerCase() !== 'csv';
    const inferred = (query.inferred ?? 'include').toLowerCase();
    return this.prisma.asRunRecord.count({
      where: {
        programId,
        isInstant: false,
        // exportWindow always sets `from` (#237), so the window always applies.
        at: atFilter,
        ...(soundExchange ? { state: 'ended' } : {}),
        ...(soundExchange && inferred !== 'include'
          ? { inferred: inferred === 'only' }
          : {}),
      },
    });
  }

  async exportCsv(programId: string, from?: Date, to?: Date): Promise<string> {
    const atFilter: { gte?: Date; lte?: Date } = {};
    if (from) atFilter.gte = from;
    if (to) atFilter.lte = to;

    const songMap = new Map<
      number,
      { id: number; title: string; artist: string }
    >();

    const header = [
      'id',
      'programId',
      'songId',
      'assetId',
      'title',
      'artist',
      'state',
      'at',
      'createdAt',
      'inferred',
      'reviewFlag',
      'endReason',
      'actorPrincipalId',
      'actorVia',
      'actorClient',
    ].join(',');

    const lines = [header];

    const songs = await this.teamDb('export', programId);

    // #237: read in pages, resolving each page's songs once.
    for await (const records of this.recordPages({
      programId,
      isInstant: false,
      ...(from || to ? { at: atFilter } : {}),
    })) {
      const missing = Array.from(
        new Set(
          records
            .map((r) => r.songId)
            .filter(
              (id): id is number => typeof id === 'number' && !songMap.has(id),
            ),
        ),
      );
      if (missing.length && songs) {
        for (const song of await songs.song.findMany({
          where: { id: { in: missing } },
          select: { id: true, title: true, artist: true },
        }))
          songMap.set(song.id, song);
      }
      for (const r of records) {
        const song = r.songId !== null ? songMap.get(r.songId) : undefined;
        const title = song?.title ?? '';
        const artist = song?.artist ?? '';

        const row = [
          escapeCsvField(r.id),
          escapeCsvField(r.programId),
          escapeCsvField(r.songId),
          escapeCsvField(r.assetId),
          escapeCsvField(title),
          escapeCsvField(artist),
          escapeCsvField(r.state),
          escapeCsvField(r.at.toISOString()),
          escapeCsvField(r.createdAt.toISOString()),
          escapeCsvField(r.inferred === true),
          escapeCsvField(r.reviewFlag),
          escapeCsvField(r.endReason),
          escapeCsvField(r.actorPrincipalId),
          escapeCsvField(r.actorVia),
          escapeCsvField(r.actorClient),
        ].join(',');

        lines.push(row);
      }
    }

    return lines.join('\n');
  }

  /**
   * The records matching `where`, in time order, AS_RUN_PAGE_SIZE at a time
   * (#237): no read loads a whole window at once.
   */
  private async *recordPages(
    where: Prisma.AsRunRecordWhereInput,
  ): AsyncGenerator<AsRunRecordRow[]> {
    let cursor: number | undefined;
    for (;;) {
      const page = await this.prisma.asRunRecord.findMany({
        where,
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
        take: AS_RUN_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (page.length) yield page;
      if (page.length < AS_RUN_PAGE_SIZE) return;
      cursor = page[page.length - 1].id;
    }
  }

  async exportSoundExchange(
    programId: string,
    from?: Date,
    to?: Date,
    inferred: AsRunInferredFilter = 'include',
  ): Promise<string> {
    const header = [
      'Transmission Category Code',
      'Featured Artist Name',
      'Sound Recording Title',
      'ISRC',
      'Album Title',
      'Marketing Label',
      'Actual Total Performances',
    ].join(',');

    const gapHeader = [
      'Missing Fields',
      'Featured Artist Name',
      'Sound Recording Title',
      'ISRC',
      'Actual Total Performances',
    ].join(',');

    const lines = [header];
    const gapLines: string[] = [];

    for (const performance of await this.summarizePerformances(
      programId,
      from,
      to,
      inferred,
    )) {
      // #919: the ISRC from the file's analysis; a row without one is a gap, never a silent blank.
      const isrc = normalizeIsrc(performance.isrc ?? null) ?? '';
      const albumTitle = '';
      const marketingLabel = '';
      const categoryCode = 'E'; // Eligible nonsubscription transmission (37 CFR § 370.4)

      const required: [name: string, value: string][] = [
        ['ISRC', isrc],
        ['Featured Artist Name', performance.artist],
        ['Sound Recording Title', performance.title],
      ];
      const missing = required
        .filter(([, value]) => value.trim() === '')
        .map(([name]) => name);

      const row = [
        escapeCsvField(categoryCode),
        escapeCsvField(performance.artist),
        escapeCsvField(performance.title),
        escapeCsvField(isrc),
        escapeCsvField(albumTitle),
        escapeCsvField(marketingLabel),
        escapeCsvField(performance.count),
      ].join(',');

      lines.push(row);

      if (missing.length) {
        gapLines.push(
          [
            escapeCsvField(missing.join(';')),
            escapeCsvField(performance.artist),
            escapeCsvField(performance.title),
            escapeCsvField(isrc),
            escapeCsvField(performance.count),
          ].join(','),
        );
      }
    }

    // The gaps follow the main table after one blank line; no section when there are none.
    if (gapLines.length) lines.push('', gapHeader, ...gapLines);

    return lines.join('\n');
  }

  /**
   * The counted performances of each sound recording in a window: the rows of
   * the SoundExchange export, as data. Inferred ends count as performances;
   * `only` and `exclude` list them separately from ends that are not inferred
   * (Palazzo's reported ends, operator stops and manual cuts). A superseded end
   * is inferred. In SoundExchange Report of Use, performances are based on
   * completed plays (state = 'ended'); a preempted announced song is recorded,
   * never counted.
   */
  async summarizePerformances(
    programId: string,
    from?: Date,
    to?: Date,
    inferred: AsRunInferredFilter = 'include',
  ): Promise<AsRunPerformance[]> {
    const atFilter: { gte?: Date; lte?: Date } = {};
    if (from) atFilter.gte = from;
    if (to) atFilter.lte = to;

    // #237: read the window in pages and keep only one record per sound
    // recording, so memory follows the distinct recordings, not the plays.
    const performanceCounts = new Map<
      string,
      { count: number; record: AsRunRecordRow }
    >();
    for await (const page of this.recordPages({
      programId,
      state: 'ended',
      isInstant: false,
      ...(from || to ? { at: atFilter } : {}),
      ...(inferred === 'include' ? {} : { inferred: inferred === 'only' }),
    })) {
      for (const r of page) {
        // A preempted announced song is recorded, never counted.
        if (AS_RUN_UNCOUNTED_END_REASONS.includes(r.endReason ?? '')) continue;
        const key =
          r.songId !== null
            ? `song:${r.songId}`
            : r.assetId !== null
              ? `asset:${r.assetId}`
              : `record:${r.id}`;
        const existing = performanceCounts.get(key);
        if (existing) existing.count += 1;
        else performanceCounts.set(key, { count: 1, record: r });
      }
    }
    const records = [...performanceCounts.values()].map(({ record }) => record);

    const songIds = Array.from(
      new Set(
        records
          .map((r) => r.songId)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );

    const db =
      songIds.length || records.some((r) => r.assetId !== null)
        ? await this.teamDb('summary', programId)
        : null;
    const songs = db
      ? await db.song.findMany({
          where: { id: { in: songIds } },
          select: { id: true, title: true, artist: true, assetId: true },
        })
      : [];
    const songMap = new Map(songs.map((s) => [s.id, s]));

    // #919: the file a play is of is the asset it was recorded against, or the song's own file for a song-only play.
    const playedAssetId = (r: AsRunRecordRow): string | null =>
      r.assetId ??
      (r.songId !== null ? (songMap.get(r.songId)?.assetId ?? null) : null);
    const assetIds = Array.from(
      new Set(
        records
          .map(playedAssetId)
          .filter((id): id is string => typeof id === 'string'),
      ),
    );

    const assets = db
      ? await db.mediaAsset.findMany({
          where: { id: { in: assetIds } },
          select: { id: true, name: true },
        })
      : [];
    const assetMap = new Map(assets.map((a) => [a.id, a]));

    // The ISRC is read only for assets the team-scoped read returned, so another team's file never leaks in.
    const scopedAssetIds = assets.map((a) => a.id);
    const analyses =
      db && scopedAssetIds.length
        ? await db.mediaAssetAnalysis.findMany({
            where: { assetId: { in: scopedAssetIds } },
            select: { assetId: true, isrc: true },
          })
        : [];
    const isrcByAsset = new Map(
      analyses.map((a) => [a.assetId, normalizeIsrc(a.isrc)]),
    );

    return [...performanceCounts.values()].map(({ count, record }) => {
      const song =
        record.songId !== null ? songMap.get(record.songId) : undefined;
      const asset =
        record.assetId !== null ? assetMap.get(record.assetId) : undefined;
      const fileId = playedAssetId(record);
      const isrc = fileId !== null ? (isrcByAsset.get(fileId) ?? null) : null;
      return {
        songId: record.songId,
        assetId: record.assetId,
        artist: song?.artist ?? '',
        title: song?.title ?? asset?.name ?? '',
        count,
        isrc,
      };
    });
  }

  /**
   * The log rows of a window in time order, as the CSV export lists them, at
   * most `limit` of them. `truncated` is true when the window holds more.
   */
  async listRecords(
    programId: string,
    from: Date,
    to: Date,
    limit: number,
  ): Promise<{ records: AsRunListedRecord[]; truncated: boolean }> {
    const rows = await this.prisma.asRunRecord.findMany({
      where: { programId, at: { gte: from, lte: to } },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const songIds = Array.from(
      new Set(
        page
          .map((r) => r.songId)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    const db = songIds.length ? await this.teamDb('list', programId) : null;
    const songs = db
      ? await db.song.findMany({
          where: { id: { in: songIds } },
          select: { id: true, title: true, artist: true },
        })
      : [];
    const songMap = new Map(songs.map((s) => [s.id, s]));
    return {
      truncated: rows.length > limit,
      records: page.map((r) => {
        const song = r.songId !== null ? songMap.get(r.songId) : undefined;
        return {
          id: r.id,
          songId: r.songId,
          assetId: r.assetId,
          title: song?.title ?? '',
          artist: song?.artist ?? '',
          state: r.state,
          at: r.at,
          playbackRequestId: r.playbackRequestId,
          inferred: r.inferred === true,
          reviewFlag: r.reviewFlag,
          endReason: r.endReason,
          actorPrincipalId: r.actorPrincipalId,
          actorVia: r.actorVia,
          actorClient: r.actorClient,
        };
      }),
    };
  }
}
