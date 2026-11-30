import { isProductionEnvironment } from './config/local-media';
import { validateProgramTemplateOrigins } from './config/runtime-secret-contract';
import { MCP_PUBLIC_ORIGIN } from './mcp/mcp.constants';

/**
 * The desktop console's WebView (the Tauri app, gaulatti/bastille#32): macOS serves its page from tauri://localhost,
 * Windows and Linux from http://tauri.localhost. Always own origins, whatever ALCANTARA_OWN_ORIGINS says, so no
 * configuration change can lock the pilot out. Only a native app sends these, and a native app is not bound by CORS
 * at all, so allowing them grants nothing new.
 */
export const PILOT_ORIGINS: readonly string[] = [
  'tauri://localhost',
  'http://tauri.localhost',
];

/** The console's web domains, Alcántara's own origins when `ALCANTARA_OWN_ORIGINS` is not set. */
export const DEFAULT_OWN_ORIGINS: readonly string[] = [
  'https://alcantara.gaulatti.com',
  'https://alcantara.dev',
  'https://alcantara.gt',
];

/** scheme://host[:port] and nothing else; tauri://localhost has no web origin, so URL.origin cannot check it. */
const ORIGIN_SHAPE = /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;

/**
 * Alcántara's own origins, which operate every program: the console's web domains (`ALCANTARA_OWN_ORIGINS`,
 * comma-separated, when set, else DEFAULT_OWN_ORIGINS), plus, always, the pilot's PILOT_ORIGINS and the API's own
 * origin (MCP_PUBLIC_ORIGIN: the MCP consent page, gaulatti/bastille#34, is served from it and posts its form back
 * to it, and a same-origin request is not a cross-origin one).
 */
export function ownOrigins(
  environment: Record<string, string | undefined> = process.env,
): Set<string> {
  const configured = (environment.ALCANTARA_OWN_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  for (const origin of configured) {
    if (!ORIGIN_SHAPE.test(origin) || origin === 'null')
      throw new Error('ALCANTARA_OWN_ORIGINS contains an invalid origin');
  }
  return new Set<string>([
    MCP_PUBLIC_ORIGIN,
    ...PILOT_ORIGINS,
    ...(configured.length > 0 ? configured : DEFAULT_OWN_ORIGINS),
  ]);
}

/** Origins whose browser pages may call the API. Read when the app starts, after runtime secrets load. */
export function getAllowedOrigins(
  environment: Record<string, string | undefined> = process.env,
): Set<string> {
  const configuredOrigins = (
    environment.ALLOWED_ORIGINS ??
    environment.FRONTEND_ORIGIN ??
    ''
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const templateOrigins = validateProgramTemplateOrigins(
    environment.PROGRAM_TEMPLATE_ORIGINS ?? '',
  );

  // https://fifthbell.com and https://cdn.fifthbell.com are fifthbell's public page origins: see PROGRAM_PUBLIC_ORIGINS.
  return new Set<string>([
    ...ownOrigins(environment),
    ...configuredOrigins,
    ...templateOrigins,
  ]);
}

/**
 * Per-program origins (alcantara#25). The Fifth Bell page (https://cdn.fifthbell.com/html/program.html, Brokaw)
 * is the only public page of the fifthbell program, so:
 * - fifthbell's routes answer only its own public origins and Alcántara's own (the console, the desktop app,
 *   the API), not other configured or template origins;
 * - its public origins are read-only: GET/HEAD on that program's own routes (/program/fifthbell/...) and the
 *   anonymous public output token. They never reach another program, an operator route, a write or a non-program
 *   route. (Only fifthbell's template is hosted on cdn.fifthbell.com, checked 2026-11-30.)
 */
const PROGRAM_PUBLIC_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  fifthbell: ['https://fifthbell.com', 'https://cdn.fifthbell.com'],
};

const PUBLIC_PAGE_ORIGINS = new Set(
  Object.values(PROGRAM_PUBLIC_ORIGINS).flat(),
);

/** The programs each public page origin belongs to. */
const PUBLIC_ORIGIN_PROGRAMS = new Map<string, string[]>();
for (const [program, origins] of Object.entries(PROGRAM_PUBLIC_ORIGINS))
  for (const origin of origins)
    PUBLIC_ORIGIN_PROGRAMS.set(origin, [
      ...(PUBLIC_ORIGIN_PROGRAMS.get(origin) ?? []),
      program,
    ]);

const PUBLIC_OUTPUT_TOKEN_PATH = '/webrtc/public-output-token';
const PROGRAM_ROUTE = /^\/program\/([^/?]+)(?:\/|$)/;

/** The program a route belongs to, or null for a route outside /program/:programId. */
export function routeProgram(url: string): string | null {
  const match = PROGRAM_ROUTE.exec(url.split('?')[0]);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Whether a public page origin may make this request (the method a preflight asks for, else the request's):
 * the public output token, or a read of one of its own programs' routes.
 */
export function publicPageOriginAllows(
  origin: string,
  method: string,
  url: string,
): boolean {
  const verb = method.toUpperCase();
  if (url.split('?')[0] === PUBLIC_OUTPUT_TOKEN_PATH) return verb === 'POST';
  const program = routeProgram(url);
  return (
    program !== null &&
    (PUBLIC_ORIGIN_PROGRAMS.get(origin) ?? []).includes(program) &&
    (verb === 'GET' || verb === 'HEAD')
  );
}

/** A page served from this machine: the local stack's browser origins, never production's. */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

interface CorsRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

const header = (request: CorsRequest, name: string) => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * The API's CORS policy: the listed origins, and outside production a page served from this machine. A
 * program's public origins and routes follow PROGRAM_PUBLIC_ORIGINS. The opaque
 * "null" origin is never allowed. An origin outside the policy is refused without an error: the response simply
 * carries no CORS headers, so the browser blocks it, instead of the request failing with a server error.
 */
export function corsOptions(
  environment: Record<string, string | undefined> = process.env,
) {
  // A partial environment (tests) adds to the process's; production passes nothing and reads the process's.
  const merged = { ...process.env, ...environment };
  const allowedOrigins = getAllowedOrigins(merged);
  const own = ownOrigins(merged);
  const production = isProductionEnvironment(environment);
  const base = {
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Renderer-Key',
    ],
  };
  const allows = (request: CorsRequest): boolean => {
    const origin = header(request, 'origin');
    if (!origin) return true;
    const local = !production && LOCAL_ORIGIN.test(origin);
    const program = routeProgram(request.url);
    const programOrigins =
      program === null ? undefined : PROGRAM_PUBLIC_ORIGINS[program];
    if (programOrigins && !programOrigins.includes(origin)) {
      return own.has(origin) || local;
    }
    if (PUBLIC_PAGE_ORIGINS.has(origin)) {
      const method =
        request.method.toUpperCase() === 'OPTIONS'
          ? (header(request, 'access-control-request-method') ?? '')
          : request.method;
      return publicPageOriginAllows(origin, method, request.url);
    }
    return allowedOrigins.has(origin) || local;
  };
  return {
    ...base,
    // The origin-only policy, for callers without a request: a public page origin is refused here.
    origin: (
      origin: string | undefined,
      callback: (error: Error | null, allow: boolean) => void,
    ) =>
      callback(null, allows({ method: 'GET', url: '', headers: { origin } })),
    // @fastify/cors decides per request, so a program-scoped origin can be held to its program's routes.
    delegator: (
      request: CorsRequest,
      callback: (error: Error | null, options: Record<string, unknown>) => void,
    ) => callback(null, { ...base, origin: allows(request) }),
  };
}
