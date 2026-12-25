import { randomBytes } from 'node:crypto';
import type { FlightCue } from './flight.types';

/**
 * gaulatti/alcantara#424 (#222 R3): rundown recipes. A recipe use is written into a
 * rundown as ordinary cues of the eight existing kinds, each tagged with the use it
 * belongs to (contract C1) and given an id derived from the use and the step
 * (contract C2), so a rebuild keeps ids and the engine's bindings to them. Nothing
 * here touches the database: this module turns a recipe, a song and a label into
 * cues, and finds the uses inside a rundown.
 */

/** The song recipe's steps, in the order they air. */
export const RECIPE_STEPS = [
  'bumperPoint',
  'bumper',
  'hold',
  'song',
  'slideshowPoint',
  'slideshow',
  'songEnd',
  'back',
] as const;
/**
 * Every step a recipe may enable, in airing order: the song recipe's eight (its default), `fakePlay`, and
 * `backToPrevious`, which returns to the scene that was on air when the use began, whatever it was.
 * `fakePlay` shows the song as now playing on the slideshow scene with no audio at all: no track plays,
 * so nothing depends on its length, and it stays until the operator moves on.
 */
export const ALL_RECIPE_STEPS = [
  'bumperPoint',
  'bumper',
  'hold',
  'song',
  'slideshowPoint',
  'fakePlay',
  'slideshow',
  'songEnd',
  'back',
  'backToPrevious',
] as const;
export type RecipeStep = (typeof ALL_RECIPE_STEPS)[number];

export const MAX_ARTIST_LENGTH = 200;

/** The slideshow's scene metadata key (frontend `models/components.ts`). The bumper's key is the first
 * component of the bumper scene's layout, read from the scene (no component name is hard-coded here). */
export const SLIDESHOW_COMPONENT = 'slideshow';

/** The scene metadata key the `fakePlay` step sets: the song the program row shows as now playing. */
export const FAKE_PLAY_KEY = 'fakePlay';

export const MAX_HOLD_MS = 60_000;

/** Contract C1: the tag every cue of one use carries. */
export interface RecipeUseTag {
  useId: string;
  recipeId: number;
  recipeRevision: number;
  step: string;
  /** A use is built for a song (`songId`) or, for an announcement, for an artist alone (`artist`). */
  params: { songId?: number; artist?: string; labelId?: string | null };
}

export type RecipeCue = FlightCue & { recipeUse: RecipeUseTag };

export interface RecipeDefinition {
  id: number;
  revision: number;
  bumperSceneId: number | null;
  slideshowSceneId: number | null;
  returnSceneId: number | null;
  transitionId: string;
  holdMs: number;
  steps: RecipeStep[];
}

/** The first component of a layout's `componentType` list (comma-separated), or null. */
export function firstComponent(
  componentType: string | null | undefined,
): string | null {
  const first = (componentType ?? '')
    .split(',')
    .map((part) => part.trim())
    .find(Boolean);
  return first ?? null;
}

export interface RecipeSong {
  id: number;
  artist: string;
  title: string;
  coverUrl?: string | null;
}

/** An artist use: an announcement before the song is known. It has no song, so the song steps are left out. */
export interface RecipeArtist {
  artist: string;
}

export function isRecipeSong(
  subject: RecipeSong | RecipeArtist,
): subject is RecipeSong {
  return 'id' in subject;
}

const STEP_SET: ReadonlySet<string> = new Set(ALL_RECIPE_STEPS);
const USE_ID = /^use_[0-9a-f]{12}$/;

/** The enabled steps, always in airing order, each once. Unknown names are an error. */
export function normalizeRecipeSteps(value: unknown): RecipeStep[] {
  if (value === undefined || value === null) return [...RECIPE_STEPS];
  if (!Array.isArray(value)) throw new Error('steps must be a list');
  for (const step of value)
    if (typeof step !== 'string' || !STEP_SET.has(step))
      throw new Error(`unknown recipe step ${String(step)}`);
  const chosen = new Set(value as string[]);
  return ALL_RECIPE_STEPS.filter((step) => chosen.has(step));
}

export function newUseId(
  bytes: (size: number) => Buffer = randomBytes,
): string {
  return `use_${bytes(6).toString('hex')}`;
}

export function isUseId(value: unknown): value is string {
  return typeof value === 'string' && USE_ID.test(value);
}

/** Contract C2. */
export function cueIdFor(useId: string, step: RecipeStep): string {
  return `${useId}.${step}`;
}

/** The steps that change a scene's picture to the song: they need a label to be useful. */
export function stepsUsingLabel(steps: readonly RecipeStep[]): boolean {
  return steps.includes('bumperPoint') || steps.includes('slideshowPoint');
}

/**
 * The cues of one use. A step whose scene is not set on the recipe is left out, and so
 * is a hold of 0 ms: the use still plays the song. An artist use leaves out the song
 * steps and points the bumper at the artist alone (`artistOnly`), with no song title.
 */
export function expandRecipe(
  recipe: RecipeDefinition,
  subject: RecipeSong | RecipeArtist,
  labelId: string | null,
  useId: string,
  /** The bumper scene's component, whose metadata the bumper step patches; null skips that step. */
  bumperComponent: string | null = null,
  /** Every label of the use, `labelId` first: a duet has one per artist. */
  labelIds: readonly string[] = labelId === null ? [] : [labelId],
): RecipeCue[] {
  const song = isRecipeSong(subject) ? subject : null;
  const params: RecipeUseTag['params'] = song
    ? { songId: song.id, labelId }
    : { artist: subject.artist, labelId };
  const cue = (step: RecipeStep, body: Omit<FlightCue, 'id'>): RecipeCue => ({
    id: cueIdFor(useId, step),
    ...body,
    recipeUse: {
      useId,
      recipeId: recipe.id,
      recipeRevision: recipe.revision,
      step,
      params: { ...params },
    },
  });
  const cues: RecipeCue[] = [];
  for (const step of recipe.steps) {
    switch (step) {
      case 'bumperPoint':
        if (recipe.bumperSceneId !== null && bumperComponent)
          cues.push(
            cue(step, {
              kind: 'sceneUpdate',
              sceneId: recipe.bumperSceneId,
              metadataPatch: {
                // `artistOnly` is always written: the patch is merged into the scene, so a song use
                // after an announcement must turn the artist-only bumper back off.
                [bumperComponent]: {
                  artist: subject.artist,
                  songTitle: song ? song.title : '',
                  labelId,
                  // Always written, like artistOnly: a solo song after a duet must drop the other artist.
                  labelIds: [...labelIds],
                  artistOnly: !song,
                },
              },
            }),
          );
        break;
      case 'bumper':
        if (recipe.bumperSceneId !== null)
          cues.push(
            cue(step, {
              kind: 'scene',
              sceneId: recipe.bumperSceneId,
              transitionId: recipe.transitionId,
            }),
          );
        break;
      case 'hold':
        if (recipe.holdMs > 0)
          cues.push(cue(step, { kind: 'wait', durationMs: recipe.holdMs }));
        break;
      case 'song':
        if (song) cues.push(cue(step, { kind: 'playSong', songId: song.id }));
        break;
      case 'slideshowPoint':
        if (recipe.slideshowSceneId !== null)
          cues.push(
            cue(step, {
              kind: 'sceneUpdate',
              sceneId: recipe.slideshowSceneId,
              metadataPatch: {
                [SLIDESHOW_COMPONENT]: { labelId, labelIds: [...labelIds] },
              },
            }),
          );
        break;
      case 'fakePlay':
        if (song && recipe.slideshowSceneId !== null)
          cues.push(
            cue(step, {
              kind: 'sceneUpdate',
              sceneId: recipe.slideshowSceneId,
              metadataPatch: {
                [FAKE_PLAY_KEY]: {
                  artist: song.artist,
                  title: song.title,
                  coverUrl: song.coverUrl ?? '',
                },
              },
            }),
          );
        break;
      case 'slideshow':
        if (recipe.slideshowSceneId !== null)
          cues.push(
            cue(step, {
              kind: 'scene',
              sceneId: recipe.slideshowSceneId,
              transitionId: recipe.transitionId,
            }),
          );
        break;
      case 'songEnd':
        if (song) cues.push(cue(step, { kind: 'waitForSongEnd' }));
        break;
      case 'backToPrevious':
        // No scene id: the engine takes the scene that was on air when this use's first scene cue ran.
        cues.push(
          cue(step, {
            kind: 'scene',
            returnToPrevious: true,
            transitionId: recipe.transitionId,
          }),
        );
        break;
      case 'back':
        if (recipe.returnSceneId !== null)
          cues.push(
            cue(step, {
              kind: 'scene',
              sceneId: recipe.returnSceneId,
              transitionId: recipe.transitionId,
            }),
          );
        break;
    }
  }
  return cues;
}

/** A use found in a rundown: where its cues are and what it was built from. */
export interface FoundUse {
  useId: string;
  recipeId: number;
  recipeRevision: number;
  params: { songId?: number; artist?: string; labelId: string | null };
  /** Index of its first cue and one past its last, contiguous. */
  start: number;
  end: number;
}

/** A use's artist, trimmed, or null when it is not a usable one. */
export function readArtist(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const artist = value.trim();
  return artist && artist.length <= MAX_ARTIST_LENGTH ? artist : null;
}

function readTag(cue: unknown): RecipeUseTag | null {
  if (!cue || typeof cue !== 'object') return null;
  const tag = (cue as { recipeUse?: unknown }).recipeUse;
  if (!tag || typeof tag !== 'object') return null;
  const t = tag as Record<string, unknown>;
  const params = (t.params ?? {}) as Record<string, unknown>;
  const positive = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
  if (
    !isUseId(t.useId) ||
    typeof t.step !== 'string' ||
    !positive(t.recipeId) ||
    !positive(t.recipeRevision) ||
    !(positive(params.songId) || readArtist(params.artist))
  )
    return null;
  return t as unknown as RecipeUseTag;
}

/**
 * The uses in a rundown's raw items. Only contiguous cues with the same use id make a
 * use; a use split by hand-placed cues counts as several parts, and none of them is
 * rebuilt (the operator detaches or repairs it in the console).
 */
export function findRecipeUses(items: readonly unknown[]): FoundUse[] {
  const runs: FoundUse[] = [];
  let index = 0;
  while (index < items.length) {
    const tag = readTag(items[index]);
    if (!tag) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < items.length && readTag(items[end])?.useId === tag.useId)
      end += 1;
    runs.push({
      useId: tag.useId,
      recipeId: tag.recipeId,
      recipeRevision: tag.recipeRevision,
      params: {
        ...(Number.isInteger(tag.params.songId) &&
        (tag.params.songId as number) > 0
          ? { songId: tag.params.songId }
          : { artist: readArtist(tag.params.artist) as string }),
        labelId:
          typeof tag.params.labelId === 'string' ? tag.params.labelId : null,
      },
      start: index,
      end,
    });
    index = end;
  }
  const seen = new Map<string, number>();
  for (const run of runs) seen.set(run.useId, (seen.get(run.useId) ?? 0) + 1);
  return runs.filter((run) => seen.get(run.useId) === 1);
}
