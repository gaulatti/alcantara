import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function LogoWidget(props: ComponentProps<ProgramWidgets['LogoWidget']>) {
  const { LogoWidget: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
