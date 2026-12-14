import {
  createDummyPresenterHash,
  hashPresenterPassword,
  isAcceptablePresenterPassword,
  verifyPresenterPassword,
} from './presenter-password';
import { scrypt } from 'node:crypto';

jest.mock('node:crypto', () => {
  const actual =
    jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return { ...actual, scrypt: jest.fn(actual.scrypt) };
});

// gaulatti/alcantara#925: a test value only.
const SENTINEL = 'sentinel-presenter-password-0001';

describe('presenter password', () => {
  it('rejects a failed key derivation instead of producing a hash', async () => {
    const failure = new Error('key derivation failed');
    jest
      .mocked(scrypt)
      .mockImplementationOnce(
        (_password, _salt, _keylen, _options, callback) => {
          callback(failure, Buffer.alloc(0));
        },
      );
    await expect(hashPresenterPassword(SENTINEL)).rejects.toBe(failure);
  });

  it('stores only a salted scrypt hash, never the password', async () => {
    const stored = await hashPresenterPassword(SENTINEL);
    const [scheme, salt, key] = stored.split('$');
    expect(scheme).toBe('scrypt');
    expect(Buffer.from(salt, 'base64')).toHaveLength(16);
    expect(Buffer.from(key, 'base64')).toHaveLength(32);
    expect(stored).not.toContain(SENTINEL);
  });

  it('salts each hash: the same password gives different stored values', async () => {
    const first = await hashPresenterPassword(SENTINEL);
    const second = await hashPresenterPassword(SENTINEL);
    expect(first).not.toBe(second);
  });

  it('verifies the password that made the hash and refuses any other', async () => {
    const stored = await hashPresenterPassword(SENTINEL);
    await expect(verifyPresenterPassword(SENTINEL, stored)).resolves.toBe(true);
    await expect(
      verifyPresenterPassword(`${SENTINEL}-x`, stored),
    ).resolves.toBe(false);
  });

  it('never matches a malformed stored hash', async () => {
    await expect(verifyPresenterPassword(SENTINEL, '')).resolves.toBe(false);
    await expect(
      verifyPresenterPassword(SENTINEL, 'md5$AAAA$BBBB'),
    ).resolves.toBe(false);
    await expect(
      verifyPresenterPassword(SENTINEL, 'scrypt$AAAA$AAAA'),
    ).resolves.toBe(false);
  });

  it('accepts 12 to 256 UTF-8 bytes only', () => {
    expect(isAcceptablePresenterPassword('a'.repeat(11))).toBe(false);
    expect(isAcceptablePresenterPassword('a'.repeat(12))).toBe(true);
    expect(isAcceptablePresenterPassword('a'.repeat(256))).toBe(true);
    expect(isAcceptablePresenterPassword('a'.repeat(257))).toBe(false);
    expect(isAcceptablePresenterPassword('è'.repeat(6))).toBe(true);
    expect(isAcceptablePresenterPassword('è'.repeat(5))).toBe(false);
    expect(isAcceptablePresenterPassword(12345678901234)).toBe(false);
    expect(isAcceptablePresenterPassword(undefined)).toBe(false);
  });

  it('builds the dummy hash that an unknown login verifies against', async () => {
    const dummy = await createDummyPresenterHash();
    expect(dummy.startsWith('scrypt$')).toBe(true);
    await expect(verifyPresenterPassword(SENTINEL, dummy)).resolves.toBe(false);
  });
});
