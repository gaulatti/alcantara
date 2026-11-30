#!/usr/bin/env node
// End-to-end CORS regression probe (alcantara#25, f4a63ef and ef86b00). Run after every backend deploy:
//
//   node backend/scripts/cors-probe.mjs [base URL]     (default https://api.alcantara.gaulatti.com)
//   CORS_PROBE_BASE_URL=https://api.alcantara.dev node backend/scripts/cors-probe.mjs
//
// Sends only CORS preflights (OPTIONS): nothing is read, written or authenticated. Exits 1 when any case fails.
// - The desktop pilot's origins get 204 with their origin echoed, on fifthbell's routes and every other program.
// - A foreign origin is refused everywhere: no Access-Control-Allow-Origin, and never a server error.
// - Fifth Bell's public origins may only read fifthbell (GET/HEAD /program/fifthbell/...) and request the public
//   output token; a write, another program or another route is refused.

const PILOTS = ['tauri://localhost', 'http://tauri.localhost'];
const FOREIGN = 'https://cors-probe.invalid';
const FIFTHBELL = ['https://cdn.fifthbell.com', 'https://fifthbell.com'];

/** Each case: origin, method asked for, path, and whether it must be allowed. */
export const CASES = [
  ...PILOTS.flatMap((origin) => [
    [origin, 'POST', '/program/fifthbell/scenes/1/activate', true],
    [origin, 'GET', '/program/fifthbell/state', true],
    [origin, 'PUT', '/program/modoitaliano.tv/state', true],
    [origin, 'GET', '/scenes', true],
  ]),
  [FOREIGN, 'GET', '/program/fifthbell/state', false],
  [FOREIGN, 'GET', '/program/modoitaliano.tv/state', false],
  [FOREIGN, 'POST', '/webrtc/public-output-token', false],
  [FOREIGN, 'GET', '/scenes', false],
  ['null', 'GET', '/scenes', false],
  ...FIFTHBELL.flatMap((origin) => [
    [origin, 'GET', '/program/fifthbell/state', true],
    [origin, 'GET', '/program/fifthbell/events', true],
    [origin, 'HEAD', '/program/fifthbell/stingers', true],
    [origin, 'POST', '/webrtc/public-output-token', true],
    [origin, 'POST', '/program/fifthbell/state', false],
    [origin, 'PUT', '/program/fifthbell/state', false],
    [origin, 'POST', '/program/fifthbell/scenes/1/activate', false],
    [origin, 'GET', '/program/modoitaliano.tv/state', false],
    [origin, 'GET', '/program/main/events', false],
    [origin, 'GET', '/scenes', false],
    [origin, 'POST', '/webrtc/renderer-source-token', false],
  ]),
].map(([origin, method, path, allowed]) => ({ origin, method, path, allowed }));

/** Whether a preflight answer meets its case; returns the reason it does not, or null. */
export function verdict(testCase, status, allowOrigin) {
  if (status >= 500) return `server error ${status}`;
  if (testCase.allowed) {
    if (status !== 204) return `expected 204, got ${status}`;
    if (allowOrigin !== testCase.origin)
      return `expected Access-Control-Allow-Origin ${testCase.origin}, got ${allowOrigin ?? 'none'}`;
    return null;
  }
  if (allowOrigin)
    return `expected no Access-Control-Allow-Origin, got ${allowOrigin}`;
  return null;
}

export async function probe(base, fetchImpl = fetch) {
  const results = [];
  for (const testCase of CASES) {
    let status = 0;
    let allowOrigin = null;
    let reason;
    try {
      const response = await fetchImpl(`${base}${testCase.path}`, {
        method: 'OPTIONS',
        headers: {
          Origin: testCase.origin,
          'Access-Control-Request-Method': testCase.method,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      allowOrigin = response.headers.get('access-control-allow-origin');
      reason = verdict(testCase, status, allowOrigin);
    } catch (error) {
      reason = `request failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    results.push({ ...testCase, status, allowOrigin, reason });
  }
  return results;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const base = (
    process.argv[2] ??
    process.env.CORS_PROBE_BASE_URL ??
    'https://api.alcantara.gaulatti.com'
  ).replace(/\/+$/, '');
  const results = await probe(base);
  for (const r of results) {
    const mark = r.reason ? 'FAIL' : 'ok  ';
    const expect = r.allowed ? 'allow ' : 'refuse';
    console.log(
      `${mark} ${expect} ${r.origin.padEnd(26)} ${r.method.padEnd(5)} ${r.path.padEnd(38)} ${r.status}${r.reason ? `  ${r.reason}` : ''}`,
    );
  }
  const failed = results.filter((r) => r.reason).length;
  console.log(`\n${base}: ${results.length - failed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
