// The part of istanbul-lib-coverage the native entry point specs use; the package ships no types.
declare module 'istanbul-lib-coverage' {
  export function createCoverageMap(data: Record<string, unknown>): {
    merge(data: unknown): void;
  };
}
