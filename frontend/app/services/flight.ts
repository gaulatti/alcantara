import { apiUrl } from "../utils/apiBaseUrl";
import { RUNDOWN_FORBIDDEN } from "../utils/rundownForbidden";
import type { FlightCue, FlightSequence } from "../models/broadcast";

async function flightError(response: Response): Promise<Error> {
  if (response.status === 403) return new Error(RUNDOWN_FORBIDDEN);
  const body = await response.json().catch(() => null);
  const detail =
    body && typeof body === "object" && "message" in body ? body.message : null;
  return new Error(
    typeof detail === "string"
      ? detail
      : Array.isArray(detail)
        ? detail.join("; ")
        : `Rundown request failed (${response.status})`,
  );
}

export async function fetchFlightSequences(
  targetProgramId: string,
): Promise<FlightSequence[]> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight`),
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function createFlightSequence(
  targetProgramId: string,
  data: {
    name: string;
    items?: FlightCue[];
    loop?: boolean;
    scheduledAt?: string | null;
  },
): Promise<FlightSequence> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight`),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function updateFlightSequence(
  targetProgramId: string,
  sequenceId: number,
  data: {
    name?: string;
    items?: FlightCue[];
    loop?: boolean;
    scheduledAt?: string | null;
    revision?: number;
  },
): Promise<FlightSequence> {
  const res = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(targetProgramId)}/flight/${sequenceId}`,
    ),
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function deleteFlightSequence(
  targetProgramId: string,
  sequenceId: number,
): Promise<{ deletedId: number }> {
  const res = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(targetProgramId)}/flight/${sequenceId}`,
    ),
    { method: "DELETE" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function activateFlightSequence(
  targetProgramId: string,
  sequenceId: number,
): Promise<{ activeSequenceId: number | null }> {
  const res = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(targetProgramId)}/flight/${sequenceId}/activate`,
    ),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function deactivateFlightSequence(
  targetProgramId: string,
): Promise<{ activeSequenceId: null }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/deactivate`),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function startFlight(
  targetProgramId: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/start`),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function stopFlight(
  targetProgramId: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/stop`),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function goFlight(
  targetProgramId: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/go`),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

/** Plays the active sequence from one cue at once: starts there if idle, or jumps the running flight there. */
export async function playFromFlight(
  targetProgramId: string,
  itemId: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/play-from`),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId }),
    },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function resetFlight(
  targetProgramId: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/program/${encodeURIComponent(targetProgramId)}/flight/reset`),
    { method: "POST" },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

/** The event a preflight issue or warning is about: its 1-based place, the name the desk shows, and why. */
export interface PreflightEvent {
  item: number;
  name: string;
  reason: string;
}

export async function preflightFlightSequence(
  targetProgramId: string,
  sequenceId: number,
): Promise<{
  ready: boolean;
  issues: string[];
  warnings: string[];
  /** One per issue and per warning, in order: the event it is about, or null for the whole block; absent from an older backend. */
  issueEvents?: Array<PreflightEvent | null>;
  warningEvents?: Array<PreflightEvent | null>;
  /** Whether the show's radio can air the block; absent from an older backend. */
  engine?: "ready" | "not-configured" | "disabled" | "not-radio";
}> {
  const res = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(targetProgramId)}/flight/${sequenceId}/preflight`,
    ),
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export async function publishFlightSequence(
  targetProgramId: string,
  sequenceId: number,
  revision: number,
): Promise<FlightSequence> {
  const res = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(targetProgramId)}/flight/${sequenceId}/publish`,
    ),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision }),
    },
  );
  if (!res.ok) throw await flightError(res);
  return res.json();
}

export interface RadioLogRules {
  slots: { labelId: string; count: number; clockOffsetSeconds?: number }[];
  artistSeparation: number;
}

export interface FillerRules {
  labelId: string;
  artistSeparation: number;
}
export async function fillRundown(
  programId: string,
  sequenceId: number,
  revision: number,
  items: FlightCue[],
  rules: FillerRules,
): Promise<{ items: FlightCue[]; warnings: string[] }> {
  const response = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(programId)}/flight/${sequenceId}/fill`,
    ),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, items, rules }),
    },
  );
  if (!response.ok) throw await flightError(response);
  return response.json();
}

export async function generateTaggedLog(
  programId: string,
  sequenceId: number,
  revision: number,
  rules: RadioLogRules,
): Promise<{ items: FlightCue[] }> {
  const response = await fetch(
    apiUrl(
      `/program/${encodeURIComponent(programId)}/flight/${sequenceId}/generate`,
    ),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, rules }),
    },
  );
  if (!response.ok) throw await flightError(response);
  return response.json();
}
