import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function LiveIndicator(props: ComponentProps<ProgramWidgets['LiveIndicator']>) {
  const { LiveIndicator: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
