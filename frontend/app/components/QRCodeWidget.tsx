import type { ComponentProps } from 'react';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function QRCodeWidget(props: ComponentProps<ProgramWidgets['QRCodeWidget']>) {
  const { QRCodeWidget: Widget } = useProgramWidgets();
  return <Widget {...props} />;
}
