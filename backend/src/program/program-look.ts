import { BadRequestException } from '@nestjs/common';

/** The clock options a program can set for the whole show instead of scene by scene. */
export const PROGRAM_LOOK_KEYS = [
  'showWorldClocks',
  'showLogo',
  'showPlaybackProgress',
] as const;

export type ProgramLookKey = (typeof PROGRAM_LOOK_KEYS)[number];
/** A key that is absent is left to each scene. */
export type ProgramLook = Partial<Record<ProgramLookKey, boolean>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isLookKey = (key: string): key is ProgramLookKey =>
  (PROGRAM_LOOK_KEYS as readonly string[]).includes(key);

/** The look as stored, cut to its boolean keys. Null when none is set, so every option is per scene. */
export function readProgramLook(value: unknown): ProgramLook | null {
  if (!isRecord(value)) return null;
  const look: ProgramLook = {};
  for (const key of PROGRAM_LOOK_KEYS) {
    const entry = value[key];
    if (typeof entry === 'boolean') look[key] = entry;
  }
  return Object.keys(look).length > 0 ? look : null;
}

/**
 * The look a request sets: each key true, false, or null/absent for "per scene". An unknown key or a value that is
 * not a boolean is refused. Null when no key is set.
 */
export function parseProgramLook(body: unknown): ProgramLook | null {
  if (!isRecord(body)) {
    throw new BadRequestException('The show look must be an object');
  }
  const look: ProgramLook = {};
  for (const [key, entry] of Object.entries(body)) {
    if (!isLookKey(key)) {
      throw new BadRequestException(`Unknown show look option: ${key}`);
    }
    if (entry === null || entry === undefined) continue;
    if (typeof entry !== 'boolean') {
      throw new BadRequestException(`${key} must be true, false or null`);
    }
    look[key] = entry;
  }
  return Object.keys(look).length > 0 ? look : null;
}
