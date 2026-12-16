import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// The program page's own frames and notices: the brand package's, never Bleecker's.
export function CornerBug(props: ComponentProps<ProgramWidgets['CornerBug']>) {
  const { CornerBug: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}

export function FadeToBlack(props: ComponentProps<ProgramWidgets['FadeToBlack']>) {
  const { FadeToBlack: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}

export function FullScreen(props: ComponentProps<ProgramWidgets['FullScreen']>) {
  const { FullScreen: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}

export function LowerThird(props: ComponentProps<ProgramWidgets['LowerThird']>) {
  const { LowerThird: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}

export function SceneNotice(props: ComponentProps<ProgramWidgets['SceneNotice']>) {
  const { SceneNotice: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
