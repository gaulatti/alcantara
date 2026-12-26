import type { GuestScreen } from '../../utils/guestSlots';
import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../../services/api';

// "Put on air" and "Take off air" on a guest card (television). The backend takes a built-in full-frame scene of the
// guest's slot, or returns to what was on before; this reads which slot is on Program and sends the click.

export interface GuestOnAir {
  slot: number;
  builtIn: boolean;
  sceneId: number;
  sceneName: string;
}

export interface GuestOnAirApi {
  guests: readonly GuestOnAir[];
  /** The guest given the large place, null when all are equal; undefined from a backend that cannot feature one. */
  featured: number | null | undefined;
  /** The shared screen on air; undefined from a backend that cannot put one on. */
  screen: GuestScreen | null | undefined;
  /** The slot a click is being sent for. */
  pending: number | null;
  /** Why the last click did nothing, by slot. */
  errors: ReadonlyMap<number, string>;
  refresh(): Promise<void>;
  set(slot: number, onAir: boolean): Promise<void>;
  feature(slot: number, featured: boolean): Promise<void>;
  setScreen(slot: number, onAir: boolean, sound?: boolean): Promise<void>;
}

interface Answer {
  guests?: GuestOnAir[];
  featured?: number | null;
  screen?: GuestScreen | null;
}

const FAILED = 'That did not work. Try again.';

/** The backend's own words for a refusal: a source not ready, or a composed scene that carries the guest. */
async function refusal(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { message?: unknown; checks?: Array<{ ready?: boolean; reason?: unknown }> } | null;
  const reason = body?.checks?.find((check) => !check.ready)?.reason;
  if (typeof reason === 'string') return `Not put on air: ${reason}.`;
  return response.status === 409 && typeof body?.message === 'string' ? body.message : FAILED;
}

export function useGuestOnAir(programId: string, enabled: boolean): GuestOnAirApi {
  const [guests, setGuests] = useState<readonly GuestOnAir[]>([]);
  const [featured, setFeatured] = useState<number | null | undefined>(undefined);
  const [screen, setScreenOnAir] = useState<GuestScreen | null | undefined>(undefined);
  const [pending, setPending] = useState<number | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const base = `/program/${encodeURIComponent(programId)}/guest-on-air`;
  // A read that started before a click (or for another show) must not overwrite the click's answer.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const started = generation.current;
    const response = await authFetch(base).catch(() => null);
    if (!response?.ok) return;
    const body = (await response.json()) as Answer;
    if (started !== generation.current) return;
    setGuests(body.guests ?? []);
    setFeatured(body.featured);
    setScreenOnAir(body.screen);
  }, [base, enabled]);

  useEffect(() => {
    generation.current += 1;
    setGuests([]);
    setFeatured(undefined);
    setScreenOnAir(undefined);
    setErrors(new Map());
    void refresh();
    if (!enabled) return;
    // Program also changes from the control page and from other operators.
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  const send = useCallback(
    async (slot: number, path: string, change: { onAir: boolean; sound?: boolean } | { featured: boolean }) => {
      generation.current += 1;
      setPending(slot);
      setErrors((current) => new Map([...current].filter(([key]) => key !== slot)));
      const fail = (message: string) => setErrors((current) => new Map(current).set(slot, message));
      try {
        const response = await authFetch(`${base}/${path}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change),
        });
        if (!response.ok) fail(await refusal(response));
        else {
          const body = (await response.json()) as Answer;
          generation.current += 1;
          setGuests(body.guests ?? []);
          setFeatured(body.featured);
          setScreenOnAir(body.screen);
        }
      } catch {
        fail(FAILED);
      } finally {
        setPending(null);
      }
    },
    [base],
  );

  const set = useCallback((slot: number, onAir: boolean) => send(slot, `${slot}`, { onAir }), [send]);
  const feature = useCallback((slot: number, on: boolean) => send(slot, `${slot}/featured`, { featured: on }), [send]);

  const setScreen = useCallback((slot: number, onAir: boolean, sound = false) => send(slot, `${slot}/screen`, { onAir, sound }), [send]);

  return { guests, featured, screen, pending, errors, refresh, set, feature, setScreen };
}
