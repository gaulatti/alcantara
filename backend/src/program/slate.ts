import { BadRequestException } from '@nestjs/common';

/**
 * A program's no-source slate: what Croccante shows (bars, ident, clock, tone) wherever the program has no
 * source. Sent to Croccante as the DISTRIBUTE order's labels (opaque in condell v1); croccante:slate.py is the
 * other side of the contract. An empty field leaves Croccante's default: the title is the stream id, the
 * subtitle MASTER CONTROL, no location, the clock in America/New_York, tone on.
 */
export interface ProgramSlate {
  title: string;
  subtitle: string;
  location: string;
  timezone: string;
  tone: boolean;
}

export const SLATE_MAX_TEXT = 32;
export const DEFAULT_SLATE: ProgramSlate = {
  title: '',
  subtitle: '',
  location: '',
  timezone: '',
  tone: true,
};

const TEXT_FIELDS = ['title', 'subtitle', 'location', 'timezone'] as const;

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A stored or submitted slate, refusing anything malformed (submitted) or dropping it (stored). */
export function parseSlate(input: unknown, strict = true): ProgramSlate {
  const refuse = (message: string): never => {
    throw new BadRequestException(message);
  };
  const source =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : strict
        ? refuse('slate must be an object')
        : {};
  const slate: ProgramSlate = { ...DEFAULT_SLATE };
  for (const field of TEXT_FIELDS) {
    const value = source[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      if (strict) refuse(`${field} must be a string`);
      continue;
    }
    const text = value.trim();
    if (text.length > SLATE_MAX_TEXT) {
      if (strict) refuse(`${field} takes at most ${SLATE_MAX_TEXT} characters`);
      continue;
    }
    slate[field] = text;
  }
  if (slate.timezone && !validZone(slate.timezone)) {
    if (strict) refuse('timezone must be an IANA time zone, e.g. Europe/Rome');
    slate.timezone = '';
  }
  if (source.tone !== undefined) {
    if (typeof source.tone === 'boolean') slate.tone = source.tone;
    else if (strict) refuse('tone must be true or false');
  }
  return slate;
}

/** The DISTRIBUTE order's labels: only what the program set. */
export function slateLabels(slate: ProgramSlate): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const field of TEXT_FIELDS)
    if (slate[field]) labels[`slate.${field}`] = slate[field];
  if (!slate.tone) labels['slate.tone'] = 'off';
  return labels;
}
