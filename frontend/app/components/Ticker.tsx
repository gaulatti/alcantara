import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function Ticker(props: ComponentProps<ProgramWidgets['Ticker']>) {
  const { Ticker: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
