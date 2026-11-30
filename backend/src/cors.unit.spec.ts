import {
  DEFAULT_OWN_ORIGINS,
  PILOT_ORIGINS,
  corsOptions,
  getAllowedOrigins,
  ownOrigins,
  publicPageOriginAllows,
  routeProgram,
} from './cors';
import { MCP_PUBLIC_ORIGIN } from './mcp/mcp.constants';

// Sweep-4's hardening of 834bae9 (alcantara#25): Alcántara's own origins come from configuration with today's
// values as defaults, and fifthbell's public origins read only fifthbell's own routes.

const decide = (
  environment: Record<string, string | undefined>,
  origin: string,
  url: string,
  method = 'GET',
) =>
  new Promise<boolean>((resolve) =>
    corsOptions(environment).delegator(
      { method, url, headers: { origin } },
      (_error, options) => resolve(options.origin === true),
    ),
  );

const decideRequest = (
  method: string,
  url: string,
  headers: Record<string, string | string[] | undefined>,
) =>
  new Promise<boolean>((resolve) =>
    corsOptions({ NODE_ENV: 'production' }).delegator(
      { method, url, headers },
      (_error, options) => resolve(options.origin === true),
    ),
  );

describe('own origins', () => {
  it("defaults to today's console and desktop origins, with the API's own", () => {
    expect([...ownOrigins({})].sort()).toEqual(
      [MCP_PUBLIC_ORIGIN, ...PILOT_ORIGINS, ...DEFAULT_OWN_ORIGINS].sort(),
    );
    expect(DEFAULT_OWN_ORIGINS).toEqual([
      'https://alcantara.gaulatti.com',
      'https://alcantara.dev',
      'https://alcantara.gt',
    ]);
    expect(PILOT_ORIGINS).toEqual([
      'tauri://localhost',
      'http://tauri.localhost',
    ]);
  });

  it.each([
    'https://console.example.test',
    'https://alcantara.gaulatti.com',
    'http://localhost:5173',
  ])(
    'always keeps the pilot origins, whatever ALCANTARA_OWN_ORIGINS says (%s)',
    async (configured) => {
      const environment = {
        NODE_ENV: 'production',
        ALCANTARA_OWN_ORIGINS: configured,
      };
      for (const origin of PILOT_ORIGINS) {
        expect(ownOrigins(environment).has(origin)).toBe(true);
        await expect(
          decide(
            environment,
            origin,
            '/program/fifthbell/scenes/1/activate',
            'POST',
          ),
        ).resolves.toBe(true);
        await expect(decide(environment, origin, '/scenes')).resolves.toBe(
          true,
        );
      }
    },
  );

  it("takes ALCANTARA_OWN_ORIGINS instead of the console's default domains, keeping the pilot and the API", () => {
    const own = ownOrigins({
      ALCANTARA_OWN_ORIGINS:
        ' https://console.example.test , https://alcantara.dev ',
    });
    expect([...own].sort()).toEqual(
      [
        MCP_PUBLIC_ORIGIN,
        ...PILOT_ORIGINS,
        'https://console.example.test',
        'https://alcantara.dev',
      ].sort(),
    );
    expect(own.has('https://alcantara.gaulatti.com')).toBe(false);
  });

  it('keeps the defaults when ALCANTARA_OWN_ORIGINS is blank', () => {
    expect(
      ownOrigins({ ALCANTARA_OWN_ORIGINS: ' , ' }).has('https://alcantara.gt'),
    ).toBe(true);
  });

  it.each([
    'null',
    'https://a.test/path',
    'not an origin',
    'https://a.test?x=1',
  ])('refuses %j in ALCANTARA_OWN_ORIGINS at start', (origin) => {
    expect(() => ownOrigins({ ALCANTARA_OWN_ORIGINS: origin })).toThrow(
      'ALCANTARA_OWN_ORIGINS contains an invalid origin',
    );
  });

  it('puts the own origins in the allowed set beside the configured ones', () => {
    const allowed = getAllowedOrigins({
      ALCANTARA_OWN_ORIGINS: 'https://console.example.test',
      ALLOWED_ORIGINS: 'https://other.example.test',
    });
    expect(allowed.has('https://console.example.test')).toBe(true);
    expect(allowed.has('https://other.example.test')).toBe(true);
    expect(allowed.has('https://alcantara.gaulatti.com')).toBe(false);
  });

  it("lets a configured own origin operate fifthbell's routes, and drops a default it replaces", async () => {
    const environment = {
      NODE_ENV: 'production',
      ALCANTARA_OWN_ORIGINS: 'https://console.example.test',
    };
    await expect(
      decide(
        environment,
        'https://console.example.test',
        '/program/fifthbell/scenes/1/activate',
        'POST',
      ),
    ).resolves.toBe(true);
    await expect(
      decide(
        environment,
        'https://alcantara.gaulatti.com',
        '/program/fifthbell/state',
      ),
    ).resolves.toBe(false);
  });
});

describe("fifthbell's public origins", () => {
  it.each([
    ['https://cdn.fifthbell.com', 'GET', '/program/fifthbell/state', true],
    [
      'https://fifthbell.com',
      'HEAD',
      '/program/fifthbell/events?since=3',
      true,
    ],
    ['https://cdn.fifthbell.com', 'POST', '/webrtc/public-output-token', true],
    [
      'https://cdn.fifthbell.com',
      'GET',
      '/program/modoitaliano.tv/state',
      false,
    ],
    ['https://cdn.fifthbell.com', 'GET', '/program/fifthbell2/state', false],
    ['https://cdn.fifthbell.com', 'POST', '/program/fifthbell/state', false],
    ['https://cdn.fifthbell.com', 'GET', '/scenes', false],
    ['https://unknown.example.test', 'GET', '/program/fifthbell/state', false],
    ['https://cdn.fifthbell.com', 'GET', '/program/fifth%62ell/state', true],
    // A malformed escape is not decoded, so it names no program of fifthbell's.
    [
      'https://cdn.fifthbell.com',
      'GET',
      '/program/fifthbell%E0%A4%A/state',
      false,
    ],
  ])('%s %s %s → %s', (origin, method, url, allowed) => {
    expect(publicPageOriginAllows(origin, method, url)).toBe(allowed);
  });

  // A repeated header reaches the policy as an array; the first value decides.
  it.each([
    [
      'GET',
      { origin: ['https://cdn.fifthbell.com', 'https://unknown.example.test'] },
      true,
    ],
    [
      'GET',
      { origin: ['https://unknown.example.test', 'https://cdn.fifthbell.com'] },
      false,
    ],
    [
      'OPTIONS',
      {
        origin: 'https://cdn.fifthbell.com',
        'access-control-request-method': ['GET', 'POST'],
      },
      true,
    ],
    [
      'OPTIONS',
      {
        origin: 'https://cdn.fifthbell.com',
        'access-control-request-method': ['POST', 'GET'],
      },
      false,
    ],
  ])(
    'reads the first of repeated headers (%s %j → %s)',
    async (method, headers, allowed) => {
      await expect(
        decideRequest(method, '/program/fifthbell/state', headers),
      ).resolves.toBe(allowed);
    },
  );

  // A preflight that names no method asks for nothing a public page may do.
  it.each(['/program/fifthbell/state', '/webrtc/public-output-token'])(
    'refuses a preflight to %s that names no method',
    async (url) => {
      await expect(
        decideRequest('OPTIONS', url, { origin: 'https://cdn.fifthbell.com' }),
      ).resolves.toBe(false);
      await expect(
        decideRequest('OPTIONS', url, {
          origin: 'https://cdn.fifthbell.com',
          'access-control-request-method': url.startsWith('/webrtc')
            ? 'POST'
            : 'GET',
        }),
      ).resolves.toBe(true);
    },
  );

  it('reads a route program with a malformed escape as written', () => {
    expect(routeProgram('/program/fifthbell%E0%A4%A/state?x=1')).toBe(
      'fifthbell%E0%A4%A',
    );
    expect(routeProgram('/program/fifth%62ell')).toBe('fifthbell');
    expect(routeProgram('/scenes')).toBeNull();
  });
});
