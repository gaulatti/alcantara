const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const {
  RUNTIME_SECRET_KEYS,
  isValidAlanaControlToken,
  normalizeAlanaControlUrl,
  parseRuntimeSecretPayload,
  validateExternalSourceEncryption,
} = require('../src/config/runtime-secret-contract');

const fixturePath = join(
  __dirname,
  'fixtures',
  'production-runtime-secret.json',
);
const contractPath = join(
  __dirname,
  '..',
  'src',
  'config',
  'runtime-secret-contract-cli.js',
);

test('accepts only the exact required production secret keys', () => {
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  payload.untrustedValue = 'must-not-enter-runtime';

  const selected = parseRuntimeSecretPayload(JSON.stringify(payload));

  assert.deepEqual(Object.keys(selected), [...RUNTIME_SECRET_KEYS]);
  assert.equal(selected.untrustedValue, undefined);
});

test('requires a 64-character lowercase hexadecimal Alana bearer token', () => {
  assert.equal(isValidAlanaControlToken('a'.repeat(64)), true);
  assert.equal(isValidAlanaControlToken('A'.repeat(64)), false);
  assert.equal(isValidAlanaControlToken('a'.repeat(63)), false);
  assert.equal(isValidAlanaControlToken(`a${' '.repeat(63)}`), false);
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  payload.alanaControlToken = ` ${payload.alanaControlToken}`;
  assert.throws(
    () => parseRuntimeSecretPayload(JSON.stringify(payload)),
    /ALANA_CONTROL_TOKEN is missing or invalid/,
  );
});

test('allows only origin-only private Alana service targets', () => {
  assert.equal(
    normalizeAlanaControlUrl('http://alana:8080'),
    'http://alana:8080',
  );
  assert.equal(
    normalizeAlanaControlUrl('https://recorder.broadcast.internal'),
    'https://recorder.broadcast.internal',
  );
  assert.throws(
    () => normalizeAlanaControlUrl('http://198.51.100.10:8080'),
    /private service hostname/,
  );
  assert.throws(
    () => normalizeAlanaControlUrl('http://-:8080'),
    /private service hostname/,
  );
  assert.throws(
    () => normalizeAlanaControlUrl('https://user:password@alana:8080/path'),
    /invalid URL/,
  );
});

test('requires a complete versioned external-source keyring', () => {
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  assert.doesNotThrow(() =>
    validateExternalSourceEncryption(
      payload.externalSourceConfigCurrentVersion,
      payload.externalSourceConfigKeys,
    ),
  );
  assert.throws(
    () =>
      validateExternalSourceEncryption('2', payload.externalSourceConfigKeys),
    /External source encryption configuration is malformed/,
  );
  assert.throws(
    () => validateExternalSourceEncryption('1', '{"1":"not-a-32-byte-key"}'),
    /External source encryption configuration is malformed/,
  );
});

test('the fixture-driven production preflight never prints configuration values', () => {
  const input = readFileSync(fixturePath, 'utf8');
  const result = spawnSync(process.execPath, [contractPath], {
    encoding: 'utf8',
    input,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Alcantara production secret contract passed\n');
  for (const value of Object.values(JSON.parse(input))) {
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(value));
  }
});

test('invalid production input fails with redacted evidence', () => {
  const sensitiveValue = 'DO_NOT_PRINT_THIS_VALUE';
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  payload.alanaControlToken = sensitiveValue;
  payload.alanaControlUrl = 'https://public.example.com';
  const input = JSON.stringify(payload);
  const result = spawnSync(process.execPath, [contractPath], {
    encoding: 'utf8',
    input,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALANA_CONTROL_TOKEN is missing or invalid/);
  assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_PRINT_THIS_VALUE/);
  assert.doesNotMatch(result.stdout + result.stderr, /public\.example\.com/);
});

test('incomplete production input names only the missing keys', () => {
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  delete payload.alanaControlToken;
  delete payload.alanaControlUrl;
  const result = spawnSync(process.execPath, [contractPath], {
    encoding: 'utf8',
    input: JSON.stringify(payload),
  });

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /missing keys: alanaControlToken, alanaControlUrl/,
  );
  for (const value of Object.values(payload)) {
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(value));
  }
});

test('accepts the optional live-source credential, absent or blank, and does not require it', () => {
  // gaulatti/alcantara#925: a test value only; the real value is owner-provisioned.
  const payload = JSON.parse(readFileSync(fixturePath, 'utf8'));
  delete payload.liveSourceAuthCredential;
  assert.equal(
    parseRuntimeSecretPayload(JSON.stringify(payload)).liveSourceAuthCredential,
    undefined,
  );

  payload.liveSourceAuthCredential = '   ';
  assert.equal(
    parseRuntimeSecretPayload(JSON.stringify(payload)).liveSourceAuthCredential,
    '',
  );

  payload.liveSourceAuthCredential = ' test-live-source-credential-value ';
  assert.equal(
    parseRuntimeSecretPayload(JSON.stringify(payload)).liveSourceAuthCredential,
    'test-live-source-credential-value',
  );

  payload.liveSourceAuthCredential = 42;
  assert.throws(
    () => parseRuntimeSecretPayload(JSON.stringify(payload)),
    /liveSourceAuthCredential is malformed/,
  );
});
