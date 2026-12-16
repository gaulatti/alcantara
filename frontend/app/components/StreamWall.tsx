import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function StreamWall(props: ComponentProps<ProgramWidgets['StreamWall']>) {
  const { StreamWall: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
