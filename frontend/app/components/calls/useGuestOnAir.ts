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
  /** The slot a click is being sent for. */
  pending: number | null;
  /** Why the last click did nothing, by slot. */
  errors: ReadonlyMap<number, string>;
  refresh(): Promise<void>;
  set(slot: number, onAir: boolean): Promise<void>;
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
    const body = (await response.json()) as { guests?: GuestOnAir[] };
    if (started === generation.current) setGuests(body.guests ?? []);
  }, [base, enabled]);

  useEffect(() => {
    generation.current += 1;
    setGuests([]);
    setErrors(new Map());
    void refresh();
    if (!enabled) return;
    // Program also changes from the control page and from other operators.
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  const set = useCallback(
    async (slot: number, onAir: boolean) => {
      generation.current += 1;
      setPending(slot);
      setErrors((current) => new Map([...current].filter(([key]) => key !== slot)));
      const fail = (message: string) => setErrors((current) => new Map(current).set(slot, message));
      try {
        const response = await authFetch(`${base}/${slot}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ onAir }),
        });
        if (!response.ok) fail(await refusal(response));
        else {
          const body = (await response.json()) as { guests?: GuestOnAir[] };
          generation.current += 1;
          setGuests(body.guests ?? []);
        }
      } catch {
        fail(FAILED);
      } finally {
        setPending(null);
      }
    },
    [base],
  );

  return { guests, pending, errors, refresh, set };
}
