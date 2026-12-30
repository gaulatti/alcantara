import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../../services/api';
import { apiUrl } from '../../utils/apiBaseUrl';
import type { CueState } from '../../utils/callerDesk';
import type { CallFailure, IcePath } from '../../utils/callTelemetry';
import type { SharedScreenTrack } from './ScreenRow';

// The guest-call lists and the per-guest return settings, read and written the same way by the Guest calls page and
// by the Callers panel of the TV control page.

export type Command = {
  id: string;
  type: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
};
export type Invitation = {
  id: string;
  programId: string;
  displayName: string;
  slotNumber: number;
  // The custom link (/join/<slug>) and its path, when the operator set one; absent from an older backend.
  slug?: string | null;
  customPath?: string | null;
  returnVideo: 'program' | 'preview' | 'none';
  returnAudioBus: string;
  sourceGain: number;
  sourceMuted: boolean;
  sourceDelayMs: number;
  expiresAt: string;
  status: 'available' | 'active' | 'revoked' | 'expired';
  commands?: Command[];
};
export type Participant = {
  invitationId: string;
  identity: string;
  name: string;
  slotNumber: number;
  connectionState: 'connected' | 'reconnecting' | 'offline';
  returnVideo: Invitation['returnVideo'];
  returnAudioBus: string;
  sourceGain: number;
  sourceMuted: boolean;
  sourceDelayMs: number;
  tracks: Array<{ sid: string; source: string; muted: boolean }>;
  commands: Command[];
  // The cue that holds now; absent from an older backend.
  cueState?: CueState | null;
  // Joined and not admitted yet; absent from a backend without screening.
  screening?: boolean;
  // Whether the call ever reported from the room; absent from an older backend.
  everJoined?: boolean;
  icePath?: IcePath | null;
  joinFailure?: CallFailure | null;
  // Whether the guest's own page has the return, from its latest report (null until it reports).
  returnReaching?: 'healthy' | 'stalled' | 'missing' | null;
};
// Whether the studio sends the return to guests: a return router publishing mix-minus tracks is in the room.
export type RoomReturn = { returnSending: boolean; returnParticipant: string | null };

export type ReturnField = 'returnVideo' | 'returnAudioBus' | 'sourceGain' | 'sourceMuted' | 'sourceDelayMs';

export const CONTROL_PLANE_UNREACHABLE = "The guest-call control plane can't be reached. Guests can't join until it is back.";
export const CALLS_FORBIDDEN = 'Your account does not have permission to see guest calls.';

export async function readError(response: Response) {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as { message?: string };
    return parsed.message || text;
  } catch {
    return text || `Request failed (${response.status})`;
  }
}

export type GuestCalls = { enabled: false } | { enabled: true; invitations: Invitation[]; participants: Participant[]; room: RoomReturn | null };

/**
 * One read of a show's guest calls: whether calls are deployed here, then the show's invitations and who is in its
 * room. `onEnabled` hears the first answer before the lists are asked for.
 */
export async function loadGuestCalls(programId: string, onEnabled?: (enabled: boolean) => void): Promise<GuestCalls> {
  // A network failure names the missing control plane, not "fetch failed".
  const configResponse = await fetch(apiUrl('/webrtc/config')).catch(() => {
    throw new Error(CONTROL_PLANE_UNREACHABLE);
  });
  if (configResponse.status === 403) throw new Error(CALLS_FORBIDDEN);
  if (!configResponse.ok) throw new Error(await readError(configResponse));
  const config = (await configResponse.json()) as { enabled?: boolean };
  const enabled = config.enabled === true;
  onEnabled?.(enabled);
  if (!enabled) return { enabled: false };
  const [invitationResponse, participantResponse] = await Promise.all([
    authFetch('/webrtc/invitations'),
    authFetch(`/webrtc/rooms/${encodeURIComponent(programId)}/participants`)
  ]);
  // Refused is not a lost connection: the page says which.
  if (invitationResponse.status === 403 || participantResponse.status === 403) throw new Error(CALLS_FORBIDDEN);
  if (!invitationResponse.ok) throw new Error(await readError(invitationResponse));
  if (!participantResponse.ok) throw new Error(await readError(participantResponse));
  const allInvitations = (await invitationResponse.json()) as Invitation[];
  const room = (await participantResponse.json()) as {
    participants: Participant[];
    room?: RoomReturn;
  };
  return {
    enabled: true,
    invitations: allInvitations.filter((item) => item.programId === programId),
    participants: room.participants,
    room: room.room ?? null
  };
}

/** Changes one of a guest's return settings; the others are sent as they stand. */
export async function patchInvitationReturn(invitation: Invitation, field: ReturnField, value: string | number | boolean) {
  const response = await authFetch(`/webrtc/invitations/${invitation.id}/return`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      returnVideo: field === 'returnVideo' ? value : invitation.returnVideo,
      returnAudioBus: field === 'returnAudioBus' ? value : invitation.returnAudioBus,
      sourceGain: field === 'sourceGain' ? value : invitation.sourceGain,
      sourceMuted: field === 'sourceMuted' ? value : invitation.sourceMuted,
      sourceDelayMs: field === 'sourceDelayMs' ? value : invitation.sourceDelayMs
    })
  });
  if (!response.ok) throw new Error(await readError(response));
}

/** The longest name a guest can have: the server keeps this many characters. */
export const GUEST_NAME_MAX = 80;

/** Renames a guest, also while they are in the call: every page in the call shows the new name without a rejoin. */
export async function renameInvitation(invitationId: string, displayName: string) {
  const response = await authFetch(`/webrtc/invitations/${invitationId}/name`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName })
  });
  if (!response.ok) throw new Error(await readError(response));
}

/** Why a custom link cannot be saved as typed, in the server's own rule; null when it can (empty removes it). */
export function slugProblem(slug: string): string | null {
  if (!slug || /^[a-z0-9][a-z0-9-]{2,39}$/.test(slug)) return null;
  return 'Use 3 to 40 lowercase letters, digits or hyphens, starting with a letter or digit.';
}

/** Sets, changes or (null) removes an invitation's custom link. Throws with the server's reason: taken, or not allowed. */
export async function setInvitationLink(invitationId: string, slug: string | null) {
  const response = await authFetch(`/webrtc/invitations/${invitationId}/link`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug })
  });
  if (!response.ok) throw new Error(await readError(response));
}

/** What a guest is sharing of their computer, as the room lists it; null while they share nothing. */
export function sharedScreen(tracks: Participant['tracks']): SharedScreenTrack | null {
  const video = tracks.find((track) => track.source === 'screen_share' && !track.muted);
  return video ? { track: video.sid, hasSound: tracks.some((track) => track.source === 'screen_share_audio') } : null;
}

/** A guest who was let in and is in the call now. */
export interface Caller {
  slot: number;
  name: string;
  invitation: Invitation;
  /** The caller in the room, for the cue that opens their sound to Program. */
  identity: string;
  /** Their sound is off Program by their route: off the broadcast, still heard by the other callers. */
  audioOff: boolean;
  /** What they share of their computer now. The call sees it; viewers do once it is put on air. */
  screen?: SharedScreenTrack | null;
}

/** Off the broadcast: Program audio off, or still silenced by the older mute that also cut the other callers' returns. */
export function callerMuted(caller: Caller): boolean {
  return caller.audioOff || caller.invitation.sourceMuted;
}

/** The guest slots whose Program audio is off, from a program's routes. A slot with no route is heard. */
function slotsOffProgram(routes: unknown): Set<number> {
  const off = new Set<number>();
  const sources = (routes as { sources?: unknown } | null)?.sources;
  for (const source of Array.isArray(sources) ? sources : []) {
    const { sourceKey, route } = source as { sourceKey?: unknown; route?: { programAudio?: unknown } | null };
    const slot = typeof sourceKey === 'string' ? /^guest:(\d+)$/.exec(sourceKey) : null;
    if (slot && route?.programAudio === false) off.add(Number(slot[1]));
  }
  return off;
}

/** Turns a caller's sound on Program on or off, and answers whether it is off now. Throws with the reason when refused. */
async function setProgramAudio(programId: string, slot: number, on: boolean): Promise<boolean> {
  const response = await authFetch(`/program/${encodeURIComponent(programId)}/guests/${slot}/program-audio`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on })
  });
  if (!response.ok) throw new Error(await readError(response));
  const routes: unknown = await response.json().catch(() => null);
  return routes ? slotsOffProgram(routes).has(slot) : !on;
}

/** Cues a caller live: their sound reaches Program only while they are. A failure is left to the Guest calls page. */
export async function cueLive(programId: string, identity: string): Promise<void> {
  await authFetch(`/webrtc/rooms/${encodeURIComponent(programId)}/participants/${encodeURIComponent(identity)}/control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'cue', cue: 'live' })
  }).catch(() => null);
}

export interface ConnectedCallersApi {
  callers: readonly Caller[];
  /** Joined and not let in yet: they wait for Admit. */
  waiting: readonly Caller[];
  /** Lets a waiting caller in. */
  admit(caller: Caller): Promise<void>;
  /** A mute is being sent. */
  busy: boolean;
  /** Why the last mute did nothing. */
  error: string | null;
  /** Takes these callers off the broadcast, or puts them back. They keep hearing each other in the call either way. */
  setMuted(targets: readonly Caller[], muted: boolean): Promise<void>;
  /** Gives a caller a new name, shown at once to everyone in the call. Empty or unchanged does nothing. */
  rename(caller: Caller, name: string): Promise<void>;
}

/** The show's callers who are admitted and connected, read every 3 seconds like the Guest calls page. */
export function useConnectedCallers(programId: string): ConnectedCallersApi {
  const [callers, setCallers] = useState<readonly Caller[]>([]);
  const [waiting, setWaiting] = useState<readonly Caller[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A read that started before a mute (or for another show) must not overwrite what the mute left.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const started = generation.current;
    // A read that fails keeps the last list: the Guest calls page is where a broken desk is reported.
    // The routes say whose sound is off Program. A read of them that fails counts nobody as muted by route.
    const [calls, off] = await Promise.all([
      loadGuestCalls(programId).catch(() => null),
      authFetch(`/program/${encodeURIComponent(programId)}/routes`)
        .then(async (response) => slotsOffProgram(response.ok ? await response.json() : null))
        .catch(() => new Set<number>())
    ]);
    if (!calls || started !== generation.current) return;
    if (!calls.enabled) {
      setWaiting([]);
      return setCallers([]);
    }
    const listed = (screening: boolean) =>
      calls.participants
        .filter((participant) => (screening ? participant.screening === true : participant.connectionState === 'connected' && !participant.screening))
        .flatMap((participant) => {
          const invitation = calls.invitations.find((item) => item.id === participant.invitationId);
          return invitation
            ? [{ slot: participant.slotNumber, name: participant.name, invitation, identity: participant.identity, audioOff: off.has(participant.slotNumber), screen: sharedScreen(participant.tracks) }]
            : [];
        })
        .sort((a, b) => a.slot - b.slot);
    setCallers(listed(false));
    setWaiting(listed(true));
  }, [programId]);

  const admit = useCallback(
    async (caller: Caller) => {
      setError(null);
      const response = await authFetch(`/webrtc/invitations/${caller.invitation.id}/admit`, { method: 'POST' }).catch(() => null);
      if (!response?.ok) setError(response ? await readError(response) : 'That did not work. Try again.');
      void refresh();
    },
    [refresh]
  );

  useEffect(() => {
    generation.current += 1;
    setCallers([]);
    setWaiting([]);
    setError(null);
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const setMuted = useCallback(
    async (targets: readonly Caller[], muted: boolean) => {
      generation.current += 1;
      setBusy(true);
      setError(null);
      // A mute turns the caller's Program audio off: off the broadcast, still heard by the other callers. An unmute
      // also clears a mute left by the older behaviour, which would keep the caller silent everywhere.
      const results = await Promise.allSettled(
        targets.map(async (caller) => {
          if (!muted && caller.invitation.sourceMuted) await patchInvitationReturn(caller.invitation, 'sourceMuted', false);
          return setProgramAudio(programId, caller.slot, !muted);
        })
      );
      const done = new Map(targets.flatMap((caller, index) => {
        const result = results[index];
        return result.status === 'fulfilled' ? [[caller.invitation.id, result.value] as const] : [];
      }));
      setCallers((current) =>
        current.map((caller) => {
          const audioOff = done.get(caller.invitation.id);
          if (audioOff === undefined) return caller;
          return { ...caller, audioOff, invitation: muted ? caller.invitation : { ...caller.invitation, sourceMuted: false } };
        })
      );
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) setError(failed.reason instanceof Error ? failed.reason.message : 'That did not work. Try again.');
      generation.current += 1;
      setBusy(false);
      void refresh();
    },
    [programId, refresh]
  );

  const rename = useCallback(
    async (caller: Caller, value: string) => {
      const name = value.trim().slice(0, GUEST_NAME_MAX);
      if (!name || name === caller.name) return;
      // A read that started before the rename still carries the old name.
      generation.current += 1;
      setError(null);
      try {
        await renameInvitation(caller.invitation.id, name);
        setCallers((current) => current.map((other) => (other.invitation.id === caller.invitation.id ? { ...other, name, invitation: { ...other.invitation, displayName: name } } : other)));
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'That did not work. Try again.');
      }
      generation.current += 1;
      void refresh();
    },
    [refresh]
  );

  return { callers, waiting, admit, busy, error, setMuted, rename };
}
