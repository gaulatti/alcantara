/** Where Alcántara's console is served on the web, for links people open in a plain browser. */
export const PRODUCTION_ORIGIN = 'https://alcantara.gaulatti.com';

const isWebOrigin = (origin: string | undefined): origin is string =>
  typeof origin === 'string' && /^https?:\/\/[^/]+$/.test(origin) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

/**
 * The origin to put in a link someone else will open, such as a guest invitation. Inside the desktop pilot the page
 * runs at `tauri://localhost`, which only the pilot can open, so a link must use the public web origin instead: the
 * page's own origin when it is a web one (local development included), else the build's `VITE_FQDN`, else production.
 */
export function publicOrigin(
  runtimeOrigin: string | undefined = typeof window !== 'undefined' ? window.location.origin : undefined,
  configuredFqdn: string | undefined = import.meta.env.VITE_FQDN
): string {
  if (typeof runtimeOrigin === 'string' && /^https?:\/\//.test(runtimeOrigin)) return runtimeOrigin;
  if (isWebOrigin(configuredFqdn)) return configuredFqdn;
  return PRODUCTION_ORIGIN;
}
