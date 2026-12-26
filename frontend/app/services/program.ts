import { apiUrl } from '../utils/apiBaseUrl';
import { fetchProgramControl } from './programControl';
import { authFetch } from './api';
import type { ProgramState, ProgramAudioBusSettings, BroadcastSettings, ProgramAudioMeterLevels, ProgramSongPlaybackState, SceneInstantPlaybackState } from '../models/broadcast';
import { noteRendererKeyAnswer, pageRendererKey } from '../utils/rendererKey';

export async function fetchProgramState(targetProgramId: string): Promise<unknown> {
  const res = await fetchProgramControl(targetProgramId, 'state');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchProgramAudioBusSettings(targetProgramId: string): Promise<ProgramAudioBusSettings | null> {
  const res = await fetchProgramControl(targetProgramId, 'audio-bus');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function persistMixerSettings(
  targetProgramId: string,
  mixerSettings: { mainMasterVolume: number; mixerChannels: unknown }
): Promise<ProgramAudioBusSettings | null> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/audio-bus`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mixerSettings })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function saveProgramAudioBusSongSequence(
  targetProgramId: string,
  songSequence: unknown
): Promise<ProgramAudioBusSettings | null> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/audio-bus`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songSequence })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchProgramAudioMeter(targetProgramId: string): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/audio-meter`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchProgramSongPlayback(targetProgramId: string): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/song-playback`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function takeSongOffAir(targetProgramId: string): Promise<void> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/song/off-air`), {
    method: 'POST'
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function fetchSceneInstantPlayback(targetProgramId: string): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/scene-instant`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function takeSceneInstant(
  targetProgramId: string,
  sceneId: number,
  instantId: number | null
): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/scene-instant/take`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sceneId, instantId })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function stopSceneInstant(targetProgramId: string): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/scene-instant/stop`), {
    method: 'POST'
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function assignSceneToProgram(targetProgramId: string, sceneId: number): Promise<void> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/scenes`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sceneId })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function stageSceneForProgram(targetProgramId: string, sceneId: number | null): Promise<void> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/stage`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sceneId })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function activateScene(
  targetProgramId: string,
  sceneId: number,
  transitionId?: string | null
): Promise<ProgramState> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/activate`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sceneId, transitionId }),
    // A take that never answers must not leave TAKE and CUT disabled until the browser gives up.
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    const message = typeof payload?.message === 'string' ? payload.message : `The scene was not taken to Program (HTTP ${res.status}).`;
    throw new Error(message);
  }
  return res.json();
}

/**
 * Tells the API that the countdown clock of the scene on air reached zero. The API takes the scene that
 * countdown points to. A renderer page presents the renderer key it was opened with; an operator's page (the
 * console's Open Program Output, opened without a key) presents its sign-in. Either one is enough for the API.
 */
export async function completeSceneCountdown(targetProgramId: string): Promise<ProgramState> {
  const key = pageRendererKey();
  const res = await authFetch(`/program/${encodeURIComponent(targetProgramId)}/countdown/complete`, {
    method: 'POST',
    ...(key ? { headers: { 'X-Renderer-Key': key } } : {}),
  });
  if (key) noteRendererKeyAnswer(res.status);
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    const message = typeof payload?.message === 'string' ? payload.message : `The countdown did not switch scenes (HTTP ${res.status}).`;
    throw new Error(message);
  }
  return res.json();
}

export async function fetchMediaGroups(targetProgramId: string): Promise<unknown> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/media-groups`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The public station marks of a program (gaulatti/alcantara#335). Every field is optional. */
export interface ProgramBrandingMarks {
  displayName: string | null;
  callsign: string | null;
  subtitle: string | null;
  logoUrl: string | null;
  hashtag: string | null;
  siteUrl: string | null;
  defaultChyron: string | null;
}

export async function fetchProgramBranding(targetProgramId: string): Promise<ProgramBrandingMarks | null> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/branding`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function saveProgramBranding(
  targetProgramId: string,
  marks: ProgramBrandingMarks,
): Promise<ProgramBrandingMarks> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/branding`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(marks),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The program's opt-in to broadcasting (owner, 2026-12-24): on, its media chain runs Alana → Croccante → Copacabana. */
export async function fetchProgramBroadcast(targetProgramId: string): Promise<boolean> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/broadcast`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Boolean((await res.json()).enabled);
}

export async function saveProgramBroadcast(targetProgramId: string, enabled: boolean): Promise<boolean> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/broadcast`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Boolean((await res.json()).enabled);
}

/** One saved destination (YouTube, Twitch, ...) and whether this program streams to it. */
export interface StreamTarget {
  id: string;
  displayName: string;
  service: string | null;
  enabled: boolean;
}

export async function fetchStreamTargets(targetProgramId: string): Promise<StreamTarget[]> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/stream-targets`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).targets ?? [];
}

export async function saveStreamTarget(targetProgramId: string, destinationId: string, enabled: boolean): Promise<StreamTarget[]> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/stream-targets/${encodeURIComponent(destinationId)}`),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).targets ?? [];
}

/** Closes and reopens the program's output to one destination; the other outputs are not touched. */
export async function reconnectStreamTarget(targetProgramId: string, destinationId: string): Promise<StreamTarget[]> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/stream-targets/${encodeURIComponent(destinationId)}/reconnect`),
    { method: 'POST' },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).targets ?? [];
}

/** A program's no-source slate (Croccante): an empty field keeps Croccante's default. */
export interface ProgramSlate {
  title: string;
  subtitle: string;
  location: string;
  timezone: string;
  tone: boolean;
  /** The standby image Copacabana shows (an https address of a 16:9 still); empty: colour bars. */
  image: string;
}

export async function fetchProgramSlate(targetProgramId: string): Promise<ProgramSlate> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/slate`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).slate as ProgramSlate;
}

export async function saveProgramSlate(targetProgramId: string, slate: ProgramSlate): Promise<ProgramSlate> {
  const res = await fetch(apiUrl(`/program/${encodeURIComponent(targetProgramId)}/slate`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(slate),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(typeof body?.message === 'string' ? body.message : `HTTP ${res.status}`);
  }
  return (await res.json()).slate as ProgramSlate;
}
