// The program sequences and scene helpers the app uses, from the scene library. They are
// imported through this one module, so the package name lives in one place (the brand-literal ratchet,
// scripts/brand-baselines).
export * from '@modoitaliano/giorgia/scenes';

import { createContext, createElement, useContext, type ReactNode } from 'react';
import * as giorgia from '@modoitaliano/giorgia/program-widgets';
import * as brokaw from '@fifthbell/brokaw/program-widgets';

/**
 * The program output's widgets belong to the brand on air (owner ruling, 2026-12-16): ModoItaliano's
 * come from @modoitaliano/giorgia, FifthBell's from @fifthbell/brokaw, and @gaulatti/bleecker is only
 * for this app's control UI. Both packages carry the same generic widgets under the same names, so a
 * scene renders the same way on either brand; `moved-widgets.guard.test.ts` keeps Bleecker out. They live in this
 * module with the scene library so each package name stays in one place.
 */
export type ProgramBrand = 'modoitaliano' | 'fifthbell';

/** The FifthBell program's id starts with `fifthbell`; every other program airs ModoItaliano. */
export function programBrand(programId: string | null | undefined): ProgramBrand {
  return typeof programId === 'string' && programId.startsWith('fifthbell') ? 'fifthbell' : 'modoitaliano';
}

export type ProgramWidgets = typeof brokaw;

const WIDGETS: Record<ProgramBrand, ProgramWidgets> = { modoitaliano: giorgia, fifthbell: brokaw };

/** The scenes only one brand airs (the Spanish-language clocks and overlays, the chart badge), from Giorgia. */
export const extendedWidgets = giorgia;

export type { WebrtcCredentials } from '@fifthbell/brokaw/program-widgets';

export function programWidgets(brand: ProgramBrand): ProgramWidgets {
  return WIDGETS[brand];
}

const ProgramBrandContext = createContext<ProgramBrand>('modoitaliano');

/** Puts the program's brand in scope for every widget under it. */
export function ProgramBrandProvider({ programId, children }: { programId: string | null | undefined; children: ReactNode }) {
  return createElement(ProgramBrandContext.Provider, { value: programBrand(programId) }, children);
}

/** The widget set of the brand on air (ModoItaliano's outside a provider). */
export function useProgramWidgets(): ProgramWidgets {
  return WIDGETS[useContext(ProgramBrandContext)];
}
