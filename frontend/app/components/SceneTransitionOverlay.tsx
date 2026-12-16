import { GiorgiaMark } from '../program/sceneLibrary';
import { useProgramWidgets } from '../program/sceneLibrary';
import type { SceneTransitionPreset } from '../utils/sceneTransitions';

/** The scene transition overlays come from the brand package; the hit-parade wipe carries this app's brand mark. */
export function SceneTransitionOverlay({ transition }: { transition: SceneTransitionPreset }) {
  const { SceneTransitionOverlay: BrandSceneTransitionOverlay } = useProgramWidgets();
  return <BrandSceneTransitionOverlay transition={transition} brandMark={<GiorgiaMark width={340} />} />;
}
