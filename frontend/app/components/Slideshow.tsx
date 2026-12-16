import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function Slideshow(props: ComponentProps<ProgramWidgets['Slideshow']>) {
  const { Slideshow: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
