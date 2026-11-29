/**
 * The content key Palazzo keys an instant's or spot's cue measurement by (gaulatti/palazzo#64): the instant's asset id
 * and the time its audio last changed, so a replaced file arrives with a new key. Absent when the instant has no asset:
 * Palazzo then keys the item by its address, as before.
 */
export function instantContentKey(instant: {
  assetId: string | null;
  updatedAt: Date;
}): string | undefined {
  return instant.assetId
    ? `asset:${instant.assetId}:${instant.updatedAt.toISOString()}`
    : undefined;
}
