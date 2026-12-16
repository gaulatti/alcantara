import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function ChyronHolder(props: ComponentProps<ProgramWidgets['ChyronHolder']>) {
  const { ChyronHolder: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
