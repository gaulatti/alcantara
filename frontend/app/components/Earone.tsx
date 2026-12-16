import React from 'react';
import type { ComponentProps } from 'react';
import { extendedWidgets } from '../program/sceneLibrary';

const { Earone: PackageEarone } = extendedWidgets;
type EaroneProps = ComponentProps<typeof PackageEarone>;

/** The partner's logo, served from the app's public folder; the library ships no artwork. */
const EARONE_LOGO_URL = '/earone.svg';

export const Earone: React.FC<Omit<EaroneProps, 'logoUrl'>> = (props) => (
  <PackageEarone {...props} logoUrl={EARONE_LOGO_URL} />
);
