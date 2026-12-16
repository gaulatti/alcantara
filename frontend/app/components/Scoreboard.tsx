import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function Scoreboard(props: ComponentProps<ProgramWidgets['Scoreboard']>) {
  const { Scoreboard: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
