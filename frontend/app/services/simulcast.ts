import { authFetch } from './api';
import { apiUrl } from '../utils/apiBaseUrl';
import { noteRendererKeyAnswer, pageRendererKey } from '../utils/rendererKey';

/** What a television program carries: the radio, and the song that radio has on. */
export interface SimulcastLive {
  radioProgramId: string | null;
  track: { title: string; artist: string; coverUrl: string } | null;
}

export const SIMULCAST_OFF: SimulcastLive = { radioProgramId: null, track: null };

/** The operator's setting: the radio, the recipe its songs cue, and whether the simulcast is on. */
export interface SimulcastConfig {
  enabled: boolean;
  radioProgramId: string | null;
  recipeId: number | null;
}

const path = (programId: string) => `/program/${encodeURIComponent(programId)}/simulcast`;

async function refusal(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null);
  return new Error(typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`);
}

export async function fetchSimulcastLive(programId: string): Promise<unknown> {
  const response = await fetch(apiUrl(`${path(programId)}/live`));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * The address of the radio's audio, for the page's renderer key or a signed-in operator. With `burst`, it opens with the
 * seconds that were just on.
 */
export async function requestSimulcastAudio(programId: string, burst = false): Promise<string> {
  const key = pageRendererKey();
  const response = await authFetch(`${path(programId)}/audio${burst ? '?burst=1' : ''}`, {
    method: 'POST',
    ...(key ? { headers: { 'X-Renderer-Key': key } } : {}),
  });
  if (key) noteRendererKeyAnswer(response.status);
  if (!response.ok) throw await refusal(response);
  const grant = await response.json();
  if (typeof grant?.streamPath !== 'string' || !grant.streamPath.startsWith('/radio/')) throw new Error('Invalid audio grant');
  return apiUrl(grant.streamPath);
}

export async function fetchSimulcast(programId: string): Promise<SimulcastConfig> {
  const response = await fetch(apiUrl(path(programId)));
  if (!response.ok) throw await refusal(response);
  return (await response.json()).simulcast as SimulcastConfig;
}

export async function saveSimulcast(programId: string, config: SimulcastConfig): Promise<SimulcastConfig> {
  const response = await fetch(apiUrl(path(programId)), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!response.ok) throw await refusal(response);
  return (await response.json()).simulcast as SimulcastConfig;
}
