import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * A presenter's password (gaulatti/alcantara#925): a salted scrypt hash, stored as one string,
 * `scrypt$<salt base64>$<key base64>`. The password itself is never kept or returned.
 */
export const PRESENTER_PASSWORD_MIN_BYTES = 12;
export const PRESENTER_PASSWORD_MAX_BYTES = 256;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_COST = { N: 16384, r: 8, p: 1 };
/** A fixed text that no presenter can match; only its hash's cost is used, for an unknown login's verify. */
const DUMMY_PASSWORD = 'alcantara-presenter-dummy-verify';

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, SCRYPT_COST, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** Whether the password is a string of 12 to 256 UTF-8 bytes. */
export function isAcceptablePresenterPassword(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const length = Buffer.byteLength(value, 'utf8');
  return (
    length >= PRESENTER_PASSWORD_MIN_BYTES &&
    length <= PRESENTER_PASSWORD_MAX_BYTES
  );
}

export async function hashPresenterPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** True only when the password derives the stored hash; a malformed stored hash never matches. */
export async function verifyPresenterPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64');
  const expected = Buffer.from(parts[2], 'base64');
  if (salt.length !== SALT_BYTES || expected.length !== KEY_BYTES) return false;
  const actual = await deriveKey(password, salt);
  return timingSafeEqual(actual, expected);
}

/** A hash for the dummy verify: computed once per process, so an unknown login costs the same scrypt work. */
export function createDummyPresenterHash(): Promise<string> {
  return hashPresenterPassword(DUMMY_PASSWORD);
}
