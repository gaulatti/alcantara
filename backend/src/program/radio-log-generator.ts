import { BadRequestException } from '@nestjs/common';
import { artistKey } from '../artist-labels/artist-key';
import type { FlightCue, FlightCueBrokenRule } from './flight.types';
import { randomUUID } from 'node:crypto';

/** A tagged music block. A slot with no kind is a song slot. */
export interface RadioSongSlot {
  kind?: 'song';
  labelId: string;
  count: number;
  clockOffsetSeconds?: number;
}
/** A tagged music block whose first song starts at a fixed offset. */
export interface RadioHardTimeSlot {
  kind: 'hardTime';
  labelId: string;
  count: number;
  clockOffsetSeconds: number;
}
/** One cue at a fixed offset, with no song chosen from a tag. */
export interface RadioInstantSlot {
  kind: 'instant';
  clockOffsetSeconds: number;
  instantId?: number;
}
/** A reserved span at a fixed offset. It emits no cue. */
export interface RadioBreakSlot {
  kind: 'break';
  clockOffsetSeconds: number;
}
export type RadioClockSlot =
  | RadioSongSlot
  | RadioHardTimeSlot
  | RadioInstantSlot
  | RadioBreakSlot;
export interface RadioLogRules {
  slots: RadioClockSlot[];
  artistSeparation: number;
  /** The same artist may not start again within this many minutes of an earlier play. Unset: off (gaulatti/alcantara#923). */
  artistWindowMinutes?: number;
}

/** Return only tags used by song-producing slots; tagless slots ignore extra input fields. */
export function radioLogLabelIds(rules: RadioLogRules): string[] {
  return [
    ...new Set(
      rules.slots.flatMap((slot) =>
        slot.kind === 'instant' || slot.kind === 'break' ? [] : [slot.labelId],
      ),
    ),
  ];
}

export interface TaggedSong {
  title?: string;
  id: number;
  artist: string;
  durationMs: number | null;
  asset: { labels: { labelId: string; position: number }[] } | null;
}
/** An earlier play on air. `startSeconds` is relative to this block's start, negative for the prior hour. */
export interface PreviousPlay {
  artist: string;
  startSeconds: number;
}

const SLOT_KINDS: ReadonlySet<unknown> = new Set([
  'song',
  'hardTime',
  'instant',
  'break',
]);

export function parseRadioLogRules(value: unknown): RadioLogRules {
  const rules = value as RadioLogRules | null;
  if (
    !rules ||
    !Array.isArray(rules.slots) ||
    !rules.slots.length ||
    rules.slots.length > 120
  )
    throw new BadRequestException('Choose 1-120 tagged music blocks');
  if (
    !Number.isInteger(rules.artistSeparation) ||
    rules.artistSeparation < 0 ||
    rules.artistSeparation > 20
  )
    throw new BadRequestException(
      'Artist separation must be 0-20 intervening songs',
    );
  if (
    rules.artistWindowMinutes !== undefined &&
    (!Number.isInteger(rules.artistWindowMinutes) ||
      rules.artistWindowMinutes < 1 ||
      rules.artistWindowMinutes > 240)
  )
    throw new BadRequestException('Artist window must be 1-240 minutes');
  let count = 0;
  let fixed = -1;
  // Each slot is read as untrusted input until its kind and fields are checked.
  const untrusted: unknown[] = rules.slots;
  for (const [index, raw] of untrusted.entries()) {
    const block = `Block ${index + 1}`;
    const slot = raw as Record<string, unknown> | null;
    if (!slot)
      throw new BadRequestException(`${block}: choose a tag and 1-120 songs`);
    const kind = slot.kind === undefined ? 'song' : slot.kind;
    if (!SLOT_KINDS.has(kind))
      throw new BadRequestException(
        `${block}: kind must be song, hardTime, instant or break`,
      );
    if (kind === 'song' || kind === 'hardTime') {
      const { labelId } = slot;
      const songs = slot.count;
      if (
        typeof labelId !== 'string' ||
        !labelId.trim() ||
        typeof songs !== 'number' ||
        !Number.isInteger(songs) ||
        songs < 1 ||
        songs > 120
      )
        throw new BadRequestException(`${block}: choose a tag and 1-120 songs`);
      count += songs;
    }
    const offset = slot.clockOffsetSeconds;
    if (kind !== 'song' && offset === undefined)
      throw new BadRequestException(
        `${block}: an instant, hardTime or break slot needs a fixed offset`,
      );
    if (offset !== undefined) {
      if (
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset < fixed
      )
        throw new BadRequestException(
          'Fixed starts must increase from the block start',
        );
      fixed = offset;
    }
    const instantId = slot.instantId;
    if (
      kind === 'instant' &&
      instantId !== undefined &&
      (typeof instantId !== 'number' ||
        !Number.isSafeInteger(instantId) ||
        instantId < 1)
    )
      throw new BadRequestException(
        `${block}: instantId must be a positive integer`,
      );
  }
  if (count > 120)
    throw new BadRequestException('A log can contain at most 120 songs');
  if (rules.slots[0].clockOffsetSeconds !== 0)
    throw new BadRequestException('The first block must start at zero');
  return rules;
}

/** Resolve tag membership once. Persisted cues never query tags during playout. */
export function generateRadioLog(
  rules: RadioLogRules,
  songs: TaggedSong[],
  labels: { id: string; name: string }[],
  previousSongIds: number[],
  previousPlays: PreviousPlay[] = [],
): FlightCue[] {
  const windowSeconds =
    rules.artistWindowMinutes === undefined
      ? undefined
      : rules.artistWindowMinutes * 60;
  const selected: TaggedSong[] = [];
  const used = new Set<number>();
  const items: FlightCue[] = [];
  const lastUse = new Map(previousSongIds.map((id, index) => [id, index]));
  // Start times, in seconds from this block's start, of every play of each artist: earlier plays, then this log's picks.
  const startsByArtist = new Map<string, number[]>();
  const addStart = (artist: string, startSeconds: number) => {
    const key = artistKey(artist);
    const starts = startsByArtist.get(key);
    if (starts) starts.push(startSeconds);
    else startsByArtist.set(key, [startSeconds]);
  };
  for (const play of previousPlays) addStart(play.artist, play.startSeconds);
  const inWindow = (song: TaggedSong, startSeconds: number) =>
    windowSeconds !== undefined &&
    (startsByArtist.get(artistKey(song.artist)) ?? []).some(
      (other) => other <= startSeconds && startSeconds - other < windowSeconds,
    );
  // Relaxation order: strict; then the time window; then the count rule. Tags and no-repeat always hold.
  const stages: {
    brokenRule?: FlightCueBrokenRule;
    window: boolean;
    count: boolean;
  }[] = [
    { window: true, count: true },
    ...(windowSeconds === undefined
      ? []
      : [{ brokenRule: 'artistWindow' as const, window: false, count: true }]),
    { brokenRule: 'artistSeparation', window: false, count: false },
  ];
  // Where the next pick starts when no fixed offset applies: the previous pick's end.
  let cursor = 0;
  for (const [blockIndex, slot] of rules.slots.entries()) {
    if (slot.kind === 'break') continue;
    if (slot.kind === 'instant') {
      // A fixed instant advances the rundown timeline for a following unfixed song slot.
      cursor = slot.clockOffsetSeconds;
      items.push({
        id: randomUUID(),
        kind: 'instant',
        clockOffsetSeconds: slot.clockOffsetSeconds,
        ...(slot.instantId === undefined ? {} : { instantId: slot.instantId }),
      });
      continue;
    }
    const label = labels.find((candidate) => candidate.id === slot.labelId);
    if (!label)
      throw new BadRequestException(
        `Block ${blockIndex + 1}: tag no longer exists`,
      );
    const tagged = songs.filter((song) =>
      song.asset?.labels.some(
        (membership) => membership.labelId === slot.labelId,
      ),
    );
    // With the window set, a song with no duration has no place on the timeline, so it is left out.
    const noDuration = tagged.filter((song) => song.durationMs === null).length;
    const pool = (
      windowSeconds === undefined
        ? tagged
        : tagged.filter((song) => song.durationMs !== null)
    ).sort(
      (left, right) =>
        (lastUse.get(left.id) ?? -1) - (lastUse.get(right.id) ?? -1) ||
        left.asset!.labels.find((tag) => tag.labelId === slot.labelId)!
          .position -
          right.asset!.labels.find((tag) => tag.labelId === slot.labelId)!
            .position ||
        left.id - right.id,
    );
    for (let index = 0; index < slot.count; index++) {
      const start =
        index === 0 && slot.clockOffsetSeconds !== undefined
          ? slot.clockOffsetSeconds
          : cursor;
      const recentArtists = new Set(
        rules.artistSeparation === 0
          ? []
          : selected
              .slice(-rules.artistSeparation)
              .map((song) => artistKey(song.artist)),
      );
      let song: TaggedSong | undefined;
      let brokenRule: FlightCueBrokenRule | undefined;
      for (const stage of stages) {
        const recent = stage.count ? recentArtists : new Set<string>();
        song = pool.find(
          (candidate) =>
            !used.has(candidate.id) &&
            !recent.has(artistKey(candidate.artist)) &&
            !(stage.window && inWindow(candidate, start)),
        );
        if (song) {
          brokenRule = stage.brokenRule;
          break;
        }
      }
      if (!song)
        throw new BadRequestException(
          `Block ${blockIndex + 1} (${label.name}): not enough eligible songs for the count and artist separation.${
            windowSeconds === undefined
              ? ''
              : ` ${noDuration} song(s) with no duration were excluded by the artist window.`
          } Change the tag, count, or rule.`,
        );
      used.add(song.id);
      selected.push(song);
      addStart(song.artist, start);
      cursor = start + (song.durationMs ?? 0) / 1000;
      items.push({
        id: randomUUID(),
        kind: 'playSong',
        songId: song.id,
        ...(index === 0 && slot.clockOffsetSeconds !== undefined
          ? { clockOffsetSeconds: slot.clockOffsetSeconds }
          : {}),
        ...(brokenRule ? { brokenRule } : {}),
      });
    }
  }
  return items;
}
