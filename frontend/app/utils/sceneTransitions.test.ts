import { describe, expect, it } from 'vitest';
import { SCENE_TRANSITIONS, type SceneTransitionId } from './sceneTransitions';

// Regression guard (gaulatti/alcantara#931-1): these presets are pinned at the values they had at base.
// A deliberate retune updates the table below in the same change.
const PINNED: Record<SceneTransitionId, { durationMs: number; cutPointMs: number }> = {
  cut: { durationMs: 0, cutPointMs: 0 },
  'crescendo-prism': { durationMs: 1450, cutPointMs: 760 },
  'velvet-eclipse': { durationMs: 1680, cutPointMs: 880 },
  'breaking-radar': { durationMs: 1320, cutPointMs: 640 },
  'anchor-desk': { durationMs: 1540, cutPointMs: 780 },
  'election-wall': { durationMs: 1480, cutPointMs: 730 },
  'market-pulse': { durationMs: 1380, cutPointMs: 690 },
  'world-desk': { durationMs: 1600, cutPointMs: 810 },
  'festival-runway': { durationMs: 1500, cutPointMs: 760 },
  'hit-parade': { durationMs: 1420, cutPointMs: 710 },
  'webm-stinger': { durationMs: 2000, cutPointMs: 1000 }
};

describe('scene transition presets (regression guard)', () => {
  it('has exactly the 11 pinned ids, each once', () => {
    expect(SCENE_TRANSITIONS).toHaveLength(11);
    const ids = SCENE_TRANSITIONS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(11);
    expect([...ids].sort()).toEqual(Object.keys(PINNED).sort());
  });

  it.each(Object.entries(PINNED))('keeps %s at its pinned durationMs and cutPointMs', (id, pinned) => {
    const preset = SCENE_TRANSITIONS.find((item) => item.id === id);
    expect(preset).toBeDefined();
    expect(preset!.durationMs).toBe(pinned.durationMs);
    expect(preset!.cutPointMs).toBe(pinned.cutPointMs);
  });

  it('keeps cut as an instant cut', () => {
    const cut = SCENE_TRANSITIONS.find((item) => item.id === 'cut');
    expect(cut).toMatchObject({ durationMs: 0, cutPointMs: 0 });
  });
});
