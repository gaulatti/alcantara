import { BadRequestException } from '@nestjs/common';
import { artistKey } from '../artist-labels/artist-key';
import type { FlightCue } from './flight.types';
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
): FlightCue[] {
  const selected: TaggedSong[] = [];
  const used = new Set<number>();
  const items: FlightCue[] = [];
  const lastUse = new Map(previousSongIds.map((id, index) => [id, index]));
  for (const [blockIndex, slot] of rules.slots.entries()) {
    if (slot.kind === 'break') continue;
    if (slot.kind === 'instant') {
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
    const pool = songs
      .filter((song) =>
        song.asset?.labels.some(
          (membership) => membership.labelId === slot.labelId,
        ),
      )
      .sort(
        (left, right) =>
          (lastUse.get(left.id) ?? -1) - (lastUse.get(right.id) ?? -1) ||
          left.asset!.labels.find((tag) => tag.labelId === slot.labelId)!
            .position -
            right.asset!.labels.find((tag) => tag.labelId === slot.labelId)!
              .position ||
          left.id - right.id,
      );
    for (let index = 0; index < slot.count; index++) {
      const recentArtists = new Set(
        rules.artistSeparation === 0
          ? []
          : selected
              .slice(-rules.artistSeparation)
              .map((song) => artistKey(song.artist)),
      );
      const song = pool.find(
        (candidate) =>
          !used.has(candidate.id) &&
          !recentArtists.has(artistKey(candidate.artist)),
      );
      if (!song)
        throw new BadRequestException(
          `Block ${blockIndex + 1} (${label.name}): not enough eligible songs for the count and artist separation. Change the tag, count, or rule.`,
        );
      used.add(song.id);
      selected.push(song);
      items.push({
        id: randomUUID(),
        kind: 'playSong',
        songId: song.id,
        ...(index === 0 && slot.clockOffsetSeconds !== undefined
          ? { clockOffsetSeconds: slot.clockOffsetSeconds }
          : {}),
      });
    }
  }
  return items;
}
