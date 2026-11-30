import assert from 'node:assert/strict';
import test from 'node:test';
import { CASES, probe, verdict } from '../scripts/cors-probe.mjs';

test('covers the pilot, a foreign origin and fifthbell read-only', () => {
  const pilots = CASES.filter((c) => c.origin.includes('tauri'));
  assert.ok(pilots.length >= 8 && pilots.every((c) => c.allowed));
  assert.ok(
    CASES.filter((c) => c.origin === 'https://cors-probe.invalid').every(
      (c) => !c.allowed,
    ),
  );
  const cdn = CASES.filter((c) => c.origin === 'https://cdn.fifthbell.com');
  assert.ok(
    cdn
      .filter((c) => c.allowed)
      .every((c) => ['GET', 'HEAD', 'POST'].includes(c.method)),
  );
  assert.ok(
    cdn.some((c) => !c.allowed && c.path.startsWith('/program/fifthbell/')),
  );
  assert.ok(
    cdn.some((c) => !c.allowed && c.path === '/program/modoitaliano.tv/state'),
  );
});

test('an allowed case needs 204 and its origin echoed', () => {
  const allowed = { origin: 'tauri://localhost', allowed: true };
  assert.equal(verdict(allowed, 204, 'tauri://localhost'), null);
  assert.match(
    verdict(allowed, 204, null),
    /expected Access-Control-Allow-Origin/,
  );
  assert.match(verdict(allowed, 404, 'tauri://localhost'), /expected 204/);
});

test('a refused case needs no allow header and no server error', () => {
  const refused = { origin: 'https://cors-probe.invalid', allowed: false };
  assert.equal(verdict(refused, 204, null), null);
  assert.equal(verdict(refused, 404, null), null);
  assert.match(
    verdict(refused, 204, 'https://cors-probe.invalid'),
    /expected no/,
  );
  assert.match(verdict(refused, 500, null), /server error/);
});

test('probe sends only preflights and reports each case', async () => {
  const seen = [];
  const fake = async (url, init) => {
    seen.push(init.method);
    const origin = init.headers.Origin;
    const ok = origin.includes('tauri');
    return new Response(null, {
      status: 204,
      headers: ok ? { 'access-control-allow-origin': origin } : {},
    });
  };
  const results = await probe('https://api.example.test', fake);
  assert.equal(results.length, CASES.length);
  assert.ok(seen.every((m) => m === 'OPTIONS'));
  assert.ok(
    results
      .filter((r) => r.origin.includes('tauri'))
      .every((r) => r.reason === null),
  );
  assert.ok(
    results.some(
      (r) => r.origin === 'https://cdn.fifthbell.com' && r.allowed && r.reason,
    ),
  );
});
