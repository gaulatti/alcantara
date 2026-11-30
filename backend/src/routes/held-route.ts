import type { Prisma } from '@prisma/client';

/** A guest's Program route as "Put on air" found it, before it turned the picture on. */
export interface HeldRoute {
  programVideo: boolean;
  programAudio: boolean;
}

/** The route a built-in guest scene of this program turned on, or null for any other scene. */
export function heldRouteOf(
  metadata: Record<string, unknown>,
  programId: string,
): { sourceKey: string; held: HeldRoute } | null {
  const built = metadata.builtInGuest as
    | { programId?: unknown; slot?: unknown; route?: Partial<HeldRoute> | null }
    | undefined;
  return built?.programId === programId &&
    Number.isInteger(built.slot) &&
    typeof built.route?.programVideo === 'boolean' &&
    typeof built.route.programAudio === 'boolean'
    ? {
        sourceKey: `guest:${built.slot as number}`,
        held: built.route as HeldRoute,
      }
    : null;
}

/**
 * Puts a held route back, inside the transaction that takes its guest scene off Program. Compare-and-set, so nothing
 * an operator changed since is undone: audio only while it still follows video and is on (the one case "Put on air"
 * moved it), the picture only while it is still on. Answers whether anything was written.
 */
export async function releaseHeldRoute(
  tx: Prisma.TransactionClient,
  programId: string,
  sourceKey: string,
  held: HeldRoute,
): Promise<boolean> {
  const where = { programId, sourceKey, programVideo: true };
  let written = 0;
  if (!held.programAudio) {
    const audio = await tx.sourceRoute.updateMany({
      where: { ...where, audioFollowsVideo: true, programAudio: true },
      data: { programAudio: false },
    });
    written += audio.count;
  }
  if (!held.programVideo) {
    const video = await tx.sourceRoute.updateMany({
      where,
      data: { programVideo: false },
    });
    written += video.count;
  }
  if (written)
    await tx.programState.update({
      where: { programId },
      data: { routesVersion: { increment: 1 } },
    });
  return written > 0;
}
