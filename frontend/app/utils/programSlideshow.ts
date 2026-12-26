export interface SlideshowSceneLike {
  layout?: { componentType?: string | null } | null;
  metadata?: string | null;
}

function normalizeMediaGroupId(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isInteger(numeric)) {
    return null;
  }
  return numeric;
}

function slideshowProps(scene: SlideshowSceneLike | null | undefined): Record<string, unknown> | null {
  const componentTypes = scene?.layout?.componentType
    ?.split(',')
    .map((componentType) => componentType.trim())
    .filter(Boolean) ?? [];
  if (!componentTypes.includes('slideshow')) return null;

  try {
    const metadata = scene?.metadata ? JSON.parse(scene.metadata) : {};
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    const slideshow = (metadata as Record<string, unknown>).slideshow;
    return slideshow && typeof slideshow === 'object' && !Array.isArray(slideshow)
      ? (slideshow as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Every label a component shows, in order. `labelIds` comes from the song recipe (a duet has one per artist) and
 * counts only while it starts with `labelId`: a label picked by hand afterwards stands alone.
 */
export function labelIdsOf(labelId: string | null, labelIds: unknown): string[] {
  if (labelId === null) return [];
  if (!Array.isArray(labelIds) || labelIds[0] !== labelId) return [labelId];
  return [...new Set(labelIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
}

/** One item of each list in turn, so each artist of a duet is seen from the start. */
export function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  return Array.from({ length: longest }, (_, index) => lists.filter((list) => index < list.length).map((list) => list[index])).flat();
}

export function getSceneSlideshowLabelId(scene: SlideshowSceneLike | null | undefined): string | null {
  const props = slideshowProps(scene);
  if (!props) return null;
  const labelId = props.labelId;
  if (typeof labelId === 'string' && labelId.trim()) return labelId.trim();
  const legacyMediaGroupId = normalizeMediaGroupId(props.mediaGroupId);
  return legacyMediaGroupId === null ? null : `legacy-media-group:${legacyMediaGroupId}`;
}

export function getSceneSlideshowMediaGroupId(scene: SlideshowSceneLike | null | undefined): number | null {
  const props = slideshowProps(scene);
  return props ? normalizeMediaGroupId(props.mediaGroupId) : null;
}

export function getProgramSlideshowMediaGroupIds(
  activeScene: SlideshowSceneLike | null | undefined,
  stagedScene: SlideshowSceneLike | null | undefined
): number[] {
  const ids = [getSceneSlideshowMediaGroupId(activeScene), getSceneSlideshowMediaGroupId(stagedScene)];
  return [...new Set(ids.filter((id): id is number => id !== null))];
}

export function getProgramSlideshowLabelIds(
  activeScene: SlideshowSceneLike | null | undefined,
  stagedScene: SlideshowSceneLike | null | undefined
): string[] {
  const ids = [activeScene, stagedScene].flatMap((scene) => labelIdsOf(getSceneSlideshowLabelId(scene), slideshowProps(scene)?.labelIds));
  return [...new Set(ids)];
}

/** Every label a scene's components show, whatever the component: what to load before the scene is taken. */
export function sceneLabelIds(scene: SlideshowSceneLike | null | undefined): string[] {
  try {
    const metadata = scene?.metadata ? JSON.parse(scene.metadata) : {};
    if (!metadata || typeof metadata !== 'object') return [];
    const ids = Object.values(metadata as Record<string, unknown>).flatMap((props) => {
      if (!props || typeof props !== 'object') return [];
      const { labelId, labelIds } = props as Record<string, unknown>;
      return labelIdsOf(typeof labelId === 'string' && labelId.trim() ? labelId.trim() : null, labelIds);
    });
    return [...new Set(ids)];
  } catch {
    return [];
  }
}
