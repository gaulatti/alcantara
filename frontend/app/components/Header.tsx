import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function Header(props: ComponentProps<ProgramWidgets['BroadcastHeader']>) {
  const { BroadcastHeader: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
