/**
 * The public output of a program (gaulatti/alcantara#905): a room that holds only
 * what is on air, which anyone may watch. The program room also carries off-air
 * guests and talkback, and LiveKit's subscribe grant is all or nothing, so a
 * public token never names it.
 */

/** Never the shape of a program, screening or recording room: those all start `alcantara-`. */
export const publicOutputRoomName = (programId: string) =>
  `public-output-${programId}`;

/** Anonymous viewers of one program's output at once, so they cannot exhaust LiveKit. */
export const PUBLIC_OUTPUT_MAX_PARTICIPANTS = 24;
export const PUBLIC_OUTPUT_TOKEN_SECONDS = 300;
/** Tokens issued per program per window, whoever asks. */
export const PUBLIC_OUTPUT_TOKEN_LIMIT = 30;
export const PUBLIC_OUTPUT_TOKEN_WINDOW_MS = 60_000;

export const PUBLIC_OUTPUT_TOKEN_RESULTS = [
  'issued',
  'not_found',
  'rate_limited',
  'failure',
] as const;
export type PublicOutputTokenResult =
  (typeof PUBLIC_OUTPUT_TOKEN_RESULTS)[number];
