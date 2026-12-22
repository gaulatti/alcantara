import { createHash } from 'node:crypto';

/** condell#1 (stream ids): the contract's pattern for an opaque stream id. */
export const CONDELL_STREAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * alcantara#946-1: the condell stream id of a program. An id that fits the contract pattern is used as it is
 * (modoitaliano.tv); any other id becomes `p-` and the first 16 hex characters of the SHA-256 of the program id,
 * as condell#1 pins. Program ids are case-sensitive, so the hash is taken over the id exactly as given.
 */
export function condellStreamId(programId: string): string {
  if (CONDELL_STREAM_ID_PATTERN.test(programId)) return programId;
  const digest = createHash('sha256').update(programId, 'utf8').digest('hex');
  return `p-${digest.slice(0, 16)}`;
}
