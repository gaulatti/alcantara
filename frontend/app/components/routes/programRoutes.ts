import { isSourceKey, type SourceKey } from '../../models/routes';

/**
 * What each routed source has on Program, for the output page (gaulatti/alcantara#899). Only routed sources are listed:
 * a source with no route keeps its behaviour from before routing (a slotted guest shows).
 */
export type ProgramRouteMap = ReadonlyMap<SourceKey, { programVideo: boolean; programAudio: boolean }>;

function entriesOf(value: unknown): Array<[SourceKey, { programVideo: boolean; programAudio: boolean }]> {
  if (!Array.isArray(value)) return [];
  const entries: Array<[SourceKey, { programVideo: boolean; programAudio: boolean }]> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { sourceKey, programVideo, programAudio } = item as Record<string, unknown>;
    if (!isSourceKey(sourceKey) || typeof programVideo !== 'boolean' || typeof programAudio !== 'boolean') continue;
    entries.push([sourceKey, { programVideo, programAudio }]);
  }
  return entries;
}

/** `programRoutes` from POST /webrtc/renderer-state; anything malformed is left out. */
export function parseProgramRoutes(value: unknown): ProgramRouteMap {
  return new Map(entriesOf(value));
}

/** A `routes_changed` event's routes, applied over what the page knows. */
export function applyRoutesChanged(current: ProgramRouteMap, routes: unknown): ProgramRouteMap {
  const next = new Map(current);
  for (const [key, route] of entriesOf(routes)) next.set(key, route);
  return next;
}

function routeOfSlot(routes: ProgramRouteMap, slotNumber: unknown) {
  if (typeof slotNumber !== 'number') return undefined;
  const key = `guest:${slotNumber}`;
  return isSourceKey(key) ? routes.get(key) : undefined;
}

/** Whether a guest slot's picture shows on Program: yes with no route, else its `programVideo`. */
export function guestShownOnProgram(routes: ProgramRouteMap, slotNumber: unknown): boolean {
  return routeOfSlot(routes, slotNumber)?.programVideo ?? true;
}

/**
 * Whether a guest slot's sound is heard on Program: yes with no route, else its `programAudio`, so the output's guest
 * audio follows the Program bus (gaulatti/alcantara#903), apart from the picture.
 */
export function guestHeardOnProgram(routes: ProgramRouteMap, slotNumber: unknown): boolean {
  return routeOfSlot(routes, slotNumber)?.programAudio ?? true;
}

/** The same rule for an external source's picture, by its id. */
export function externalShownOnProgram(routes: ProgramRouteMap, sourceId: string): boolean {
  return routes.get(`external:${sourceId}`)?.programVideo ?? true;
}
