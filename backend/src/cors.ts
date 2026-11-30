import { isProductionEnvironment } from './config/local-media';
import { validateProgramTemplateOrigins } from './config/runtime-secret-contract';
import { MCP_PUBLIC_ORIGIN } from './mcp/mcp.constants';

/** Origins whose browser pages may call the API. Read when the app starts, after runtime secrets load. */
export function getAllowedOrigins(): Set<string> {
  const configuredOrigins = (
    process.env.ALLOWED_ORIGINS ??
    process.env.FRONTEND_ORIGIN ??
    ''
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const templateOrigins = validateProgramTemplateOrigins(
    process.env.PROGRAM_TEMPLATE_ORIGINS ?? '',
  );

  return new Set<string>([
    // The API's own origin: the MCP consent page (gaulatti/bastille#34) is
    // served from it and posts its form back to it, and a same-origin request
    // is not a cross-origin one, so allowing it grants nothing new.
    MCP_PUBLIC_ORIGIN,
    'https://alcantara.gaulatti.com',
    'https://alcantara.dev',
    'https://alcantara.gt',
    // https://fifthbell.com and https://cdn.fifthbell.com are fifthbell's public page origins: see PROGRAM_PUBLIC_ORIGINS.
    // The desktop console's WebView (the Tauri app, gaulatti/bastille#32):
    // macOS serves its page from tauri://localhost, Windows and Linux from
    // http://tauri.localhost. Only a native app sends these, and a native app
    // is not bound by CORS at all, so allowing them grants nothing new.
    'tauri://localhost',
    'http://tauri.localhost',
    ...configuredOrigins,
    ...templateOrigins,
  ]);
}

/**
 * Per-program origins (alcantara#25). The Fifth Bell page (https://cdn.fifthbell.com/html/program.html, Brokaw)
 * is the only public page of the fifthbell program, so:
 * - fifthbell's routes answer only its own public origins and Alcántara's own (the console, the desktop app,
 *   the API), not other configured or template origins;
 * - its public origins are read-only: GET/HEAD on program routes (a program template hosted on
 *   cdn.fifthbell.com may read another program, as templates do) and the anonymous public output token.
 *   They never reach an operator route, a write or a non-program route.
 */
const PROGRAM_PUBLIC_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  fifthbell: ['https://fifthbell.com', 'https://cdn.fifthbell.com'],
};

const PUBLIC_PAGE_ORIGINS = new Set(
  Object.values(PROGRAM_PUBLIC_ORIGINS).flat(),
);

/** Alcántara's own browser origins, which operate every program. */
const OWN_ORIGINS = new Set<string>([
  MCP_PUBLIC_ORIGIN,
  'https://alcantara.gaulatti.com',
  'https://alcantara.dev',
  'https://alcantara.gt',
  'tauri://localhost',
  'http://tauri.localhost',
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

/** Whether a public page origin may make this request (the method a preflight asks for, else the request's). */
export function publicPageOriginAllows(method: string, url: string): boolean {
  const verb = method.toUpperCase();
  if (url.split('?')[0] === PUBLIC_OUTPUT_TOKEN_PATH) return verb === 'POST';
  return routeProgram(url) !== null && (verb === 'GET' || verb === 'HEAD');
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
  const allowedOrigins = getAllowedOrigins();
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
      return OWN_ORIGINS.has(origin) || local;
    }
    if (PUBLIC_PAGE_ORIGINS.has(origin)) {
      const method =
        request.method.toUpperCase() === 'OPTIONS'
          ? (header(request, 'access-control-request-method') ?? '')
          : request.method;
      return publicPageOriginAllows(method, request.url);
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
