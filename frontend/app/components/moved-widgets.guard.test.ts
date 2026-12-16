import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Program output depends only on the brand's own package (owner ruling, 2026-12-16): ModoItaliano's scenes
// and widgets come from @modoitaliano/giorgia, FifthBell's from @fifthbell/brokaw, and @gaulatti/bleecker is
// only for this app's control UI. A widget that moved to a package keeps only a thin module here, which renders
// the package's component or passes the console's data into it (gaulatti/alcantara#383); a renderer that grows
// back in the app would fork the package's copy, so this fails the build when one does.

const BRAND_PACKAGE = /@modoitaliano\/giorgia\/(scenes|program-widgets)|@fifthbell\/brokaw\/(components\/|program-widgets)|program\/sceneLibrary'|scenes\/packagedScenes'/;
const BLEECKER = /['"]@gaulatti\/bleecker[^'"]*['"]|['"](\.\.?\/)+bleecker['"]/;

const MOVED = [
  'BroadcastLayout',
  'ChyronHolder',
  'ClockWidget',
  'CronicaBackground',
  'CronicaChyron',
  'CronicaReiteramos',
  'Earone',
  'Header',
  'LiveIndicator',
  'LogoWidget',
  'ProgramChrome',
  'QRCodeWidget',
  'RelojClone',
  'RelojDigitalLoopClock',
  'RelojLoopClock',
  'SceneTransitionOverlay',
  'Scoreboard',
  'Slideshow',
  'StreamWall',
  'Ticker',
  'ToniChyron',
  'ToniClock',
  'ToniLogo',
  'VideoStream',
  'WebrtcGuestSource',
];

describe('moved widgets stay thin wrappers over the brand package', () => {
  for (const name of MOVED) {
    it(`${name} wraps the brand package's component`, () => {
      const source = readFileSync(resolve('app/components', `${name}.tsx`), 'utf8');
      expect(source).toMatch(BRAND_PACKAGE);
      expect(source).not.toMatch(BLEECKER);
      expect(source.split('\n').length).toBeLessThan(100);
      expect(source).not.toMatch(/\.css'/);
    });
  }
});

// ModoItaliano-only scenes come from Giorgia itself, never from Brokaw: the wrappers read Giorgia's extended set
// (or packagedScenes, for the video player), and that set is Giorgia's.
it.each(['CronicaBackground', 'CronicaChyron', 'CronicaReiteramos', 'Earone', 'RelojClone', 'RelojDigitalLoopClock', 'RelojLoopClock', 'VideoStream'])(
  '%s is ModoItaliano, from Giorgia',
  (name) => {
    const source = readFileSync(resolve('app/components', `${name}.tsx`), 'utf8');
    expect(source).toMatch(/extendedWidgets|from '\.\.\/scenes\/packagedScenes'/);
    expect(source).not.toMatch(/@fifthbell\/brokaw/);
  },
);

it('the extended set and the program video player are Giorgia\'s', () => {
  const widgets = readFileSync(resolve('app/program', 'sceneLibrary.ts'), 'utf8');
  expect(widgets).toMatch(/import \* as giorgia from '@modoitaliano\/giorgia\/program-widgets'/);
  expect(widgets).toMatch(/export const extendedWidgets = giorgia;/);
  const scenes = readFileSync(resolve('app/scenes', 'packagedScenes.tsx'), 'utf8');
  expect(scenes).toMatch(/export \{ VideoStream \} from '@modoitaliano\/giorgia\/scenes'/);
});

// FifthBell-only scenes come from Brokaw.
it.each(['ToniChyron', 'ToniClock', 'ToniLogo'])('%s is FifthBell, from Brokaw', (name) => {
  const source = readFileSync(resolve('app/components', `${name}.tsx`), 'utf8');
  expect(source).toMatch(/from '@fifthbell\/brokaw\//);
  expect(source).not.toMatch(/@modoitaliano\/giorgia/);
});

/** Every module of this app the given entry reaches through static or lazy imports, tests left out. */
function reachableModules(entry: string): string[] {
  const seen = new Set<string>();
  const resolveImport = (from: string, spec: string): string | null => {
    const base = resolve(dirname(from), spec);
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = match[1] ?? match[2];
      if (!spec?.startsWith('.')) continue;
      const target = resolveImport(file, spec);
      if (target && !/\.test\.tsx?$/.test(target)) walk(target);
    }
  };
  walk(resolve(entry));
  return [...seen];
}

// The boundary itself: nothing the on-air page reaches may import Bleecker, directly or through the app's shim.
it('the program page reaches no Bleecker module', () => {
  const modules = reachableModules('app/routes/program.tsx');
  expect(modules.length).toBeGreaterThan(20);
  const offenders = modules
    .filter((file) => BLEECKER.test(readFileSync(file, 'utf8')) || file.endsWith(join('app', 'bleecker.ts')))
    .map((file) => relative(process.cwd(), file));
  expect(offenders).toEqual([]);
});

// And the brand packages themselves, as installed, carry no Bleecker import in what the program page loads.
it.each([
  ['@modoitaliano/giorgia', ['dist/scenes', 'dist/program-widgets']],
  ['@fifthbell/brokaw', ['dist/components/toni', 'dist/program-widgets']],
] as const)('%s program output does not import Bleecker', (pkg, folders) => {
  const offenders: string[] = [];
  const scan = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) scan(path);
      else if (/\.js$/.test(entry) && /from\s*['"]@gaulatti\/bleecker|import\(\s*['"]@gaulatti\/bleecker/.test(readFileSync(path, 'utf8'))) offenders.push(path);
    }
  };
  for (const folder of folders) scan(resolve('node_modules', pkg, folder));
  expect(offenders).toEqual([]);
});
