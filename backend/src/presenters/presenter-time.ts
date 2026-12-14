import { BadRequestException } from '@nestjs/common';

/** Sunday is 0, as in RadioDaypart. */
const WEEKDAYS: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface PresenterWindowInput {
  programStateId: number;
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
}

/**
 * The weekday (Sunday 0) and minute of the day at `now` in `timeZone`, or null when the zone
 * is not one the runtime knows (the window then cannot match: fail closed).
 */
export function localWeekdayAndMinute(
  now: Date,
  timeZone: string,
): { dayOfWeek: number; minute: number } | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
  } catch {
    return null;
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  const dayOfWeek = WEEKDAYS[part('weekday') ?? ''];
  const hour = Number(part('hour'));
  const minute = Number(part('minute'));
  if (
    dayOfWeek === undefined ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute)
  ) {
    return null;
  }
  return { dayOfWeek, minute: hour * 60 + minute };
}

/** Whether a stored window contains the local time: same weekday, start inclusive, end exclusive. */
export function windowContains(
  window: { dayOfWeek: number; startMinute: number; endMinute: number },
  local: { dayOfWeek: number; minute: number },
): boolean {
  return (
    window.dayOfWeek === local.dayOfWeek &&
    window.startMinute <= local.minute &&
    local.minute < window.endMinute
  );
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Parses windows for one request. Errors name the field and its position only, never the value.
 * endMinute must be greater than startMinute: a window never wraps past midnight.
 */
export function parsePresenterWindows(
  value: unknown,
  label = 'windows',
): Array<
  Omit<PresenterWindowInput, 'programStateId'> & { programStateId?: number }
> {
  if (!Array.isArray(value))
    throw new BadRequestException(`${label} must be a list`);
  return value.map((entry, index) => {
    const at = `${label}[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BadRequestException(`${at} must be an object`);
    }
    const window = entry as Record<string, unknown>;
    if (
      !isInteger(window.dayOfWeek) ||
      window.dayOfWeek < 0 ||
      window.dayOfWeek > 6
    ) {
      throw new BadRequestException(
        `${at}.dayOfWeek must be an integer from 0 to 6`,
      );
    }
    if (
      !isInteger(window.startMinute) ||
      window.startMinute < 0 ||
      window.startMinute > 1439
    ) {
      throw new BadRequestException(
        `${at}.startMinute must be an integer from 0 to 1439`,
      );
    }
    if (
      !isInteger(window.endMinute) ||
      window.endMinute < 1 ||
      window.endMinute > 1440
    ) {
      throw new BadRequestException(
        `${at}.endMinute must be an integer from 1 to 1440`,
      );
    }
    if (window.endMinute <= window.startMinute) {
      throw new BadRequestException(
        `${at}.endMinute must be after startMinute`,
      );
    }
    return {
      dayOfWeek: window.dayOfWeek,
      startMinute: window.startMinute,
      endMinute: window.endMinute,
      ...(window.programStateId === undefined
        ? {}
        : {
            programStateId: parseProgramStateId(
              window.programStateId,
              `${at}.programStateId`,
            ),
          }),
    };
  });
}

/** A positive integer program state id; the error names the field only. */
export function parseProgramStateId(
  value: unknown,
  field = 'programStateId',
): number {
  if (!isInteger(value) || value < 1) {
    throw new BadRequestException(`${field} must be a positive integer`);
  }
  return value;
}
