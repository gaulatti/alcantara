// On its own so that a page without scenes (the guest page, mostly on phones) does not load the brand packages.
export type ProgramBrand = 'modoitaliano' | 'fifthbell';

/** The FifthBell program's id starts with `fifthbell`; every other program airs ModoItaliano. */
export function programBrand(programId: string | null | undefined): ProgramBrand {
  return typeof programId === 'string' && programId.startsWith('fifthbell') ? 'fifthbell' : 'modoitaliano';
}
