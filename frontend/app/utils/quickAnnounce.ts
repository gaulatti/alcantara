import type { FlightCue } from "../models/broadcast";

/**
 * Announce now: on air, the operator types an artist and the bumper plays at once, whether or not the
 * artist was in the rundown. These helpers are pure: they find an existing use, pick the recipe, and
 * place a new use so the rundown never runs off its end (a non-clocked rundown that ends stops, and
 * takes the song off air).
 */

const END_HOLD_ID = "end_hold";

const same = (a: string, b: string) =>
  a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/** The first cue of an announcement use (an artist use, no song) for this artist, or null. */
export function findArtistUse(items: FlightCue[], artist: string): string | null {
  const hit = items.find(
    (cue) =>
      cue.recipeUse?.params.songId === undefined &&
      typeof cue.recipeUse?.params.artist === "string" &&
      same(cue.recipeUse.params.artist, artist),
  );
  return hit ? hit.id : null;
}

/** The recipe an announcement uses: one with a bumper and no song step. */
export function announceRecipeId(
  recipes: Array<{ id: number; steps: string[] }>,
): number | null {
  const recipe = recipes.find(
    (candidate) => candidate.steps.includes("bumper") && !candidate.steps.includes("song"),
  );
  return recipe ? recipe.id : null;
}

/**
 * The rundown with a new announcement use behind its own hold, before the rundown's final hold (added
 * when missing). Nothing at or before the cue on air (`activeIndex`) moves: if the run sits on the final
 * hold, the use goes after it, followed by a new final hold.
 */
export function withAnnouncement(
  items: FlightCue[],
  useCues: FlightCue[],
  artist: string,
  activeIndex: number,
): FlightCue[] {
  const useId = useCues[0].recipeUse?.useId ?? useCues[0].id;
  const block: FlightCue[] = [
    { id: `go_${useId}`, kind: "waitForGo", label: `Go: ${artist.trim()}` },
    ...useCues,
  ];
  const last = items.length - 1;
  const endsOnHold = last >= 0 && items[last].kind === "waitForGo";
  if (endsOnHold && last > activeIndex)
    return [...items.slice(0, last), ...block, items[last]];
  const endHold: FlightCue = {
    id: items.some((cue) => cue.id === END_HOLD_ID) ? `${END_HOLD_ID}_${useId}` : END_HOLD_ID,
    kind: "waitForGo",
    label: "Go: end of rundown",
  };
  return [...items, ...block, endHold];
}
