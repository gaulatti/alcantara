import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Room } from "livekit-client";
import { authFetch } from "../../services/api";
import { subscribeLocalAudio } from "../../utils/localAudio";
import { createGuestSoloMonitor, type SoloAudioContext } from "./guestSoloMonitor";
import { createSoloController, type SoloController } from "./guestSoloController";
import { NO_SOLO, toggleSolo, clearSolo, pruneSolo, type SoloState } from "./guestSolo";
import { guestSourceKey, panOf as storedPan } from "../../models/pan";
import type { SourceKey } from "../../models/routes";

/** A guest in the room: its LiveKit identity and its slot, which is the routing contract's key (guest:<slot>). */
export interface PresentGuest {
  identity: string;
  slot: number;
}

// The operator's solo control on /calls (gaulatti/alcantara#901). The first solo joins the operator's room with
// autoSubscribe off and plays only soloed guests' microphones into this browser. Clearing the last solo leaves the
// room. Nothing is published.

export interface GuestSoloApi {
  soloed: SoloState;
  error: string | null;
  toggle(identity: string): void;
  clear(): void;
}

/** A new AudioContext for the monitor; created inside the click so the browser lets it play. */
const newAudioContext = (): SoloAudioContext => new AudioContext() as unknown as SoloAudioContext;

export function useGuestSolo(
  programId: string,
  guests: readonly PresentGuest[],
  pans: ReadonlyMap<SourceKey, number>,
): GuestSoloApi {
  const present = useMemo(() => guests.map((guest) => guest.identity), [guests]);
  // Each guest's stored pan, read by slot. The monitor takes it when the guest's lane opens and when it changes.
  const applyPans = useCallback(
    (controller: SoloController) => {
      for (const guest of guests) controller.setPan(guest.identity, storedPan(pans, guestSourceKey(guest.slot)));
    },
    [guests, pans],
  );
  const applyPansRef = useRef(applyPans);
  applyPansRef.current = applyPans;
  const [soloed, setSoloed] = useState<SoloState>(NO_SOLO);
  const [error, setError] = useState<string | null>(null);
  const soloRef = useRef<SoloState>(NO_SOLO);
  const presentRef = useRef<readonly string[]>(present);
  presentRef.current = present;
  const contextRef = useRef<SoloAudioContext | null>(null);
  const controllerRef = useRef<SoloController | null>(null);
  const roomRef = useRef<Room | null>(null);
  const joining = useRef<Promise<SoloController> | null>(null);
  const live = useRef(true);

  const commit = useCallback((next: SoloState) => {
    soloRef.current = next;
    setSoloed(next);
  }, []);

  const tearDown = useCallback(async () => {
    const controller = controllerRef.current;
    const room = roomRef.current;
    const context = contextRef.current;
    controllerRef.current = null;
    roomRef.current = null;
    contextRef.current = null;
    joining.current = null;
    // The controller's monitor closes the context it was built on; a context with no controller is closed here.
    if (controller) await controller.dispose();
    else await context?.close().catch(() => undefined);
    room?.disconnect();
  }, []);

  const ensure = useCallback(async (): Promise<SoloController> => {
    if (controllerRef.current) return controllerRef.current;
    joining.current ??= (async () => {
      const response = await authFetch("/webrtc/operator-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ programId }),
      });
      if (!response.ok) throw new Error("The studio room is not available for solo.");
      const credentials = (await response.json()) as { serverUrl: string; token: string };
      const room = new Room();
      await room.connect(credentials.serverUrl, credentials.token, { autoSubscribe: false });
      if (!live.current) {
        room.disconnect();
        throw new Error("The desk closed before solo could start.");
      }
      const context = contextRef.current ?? newAudioContext();
      contextRef.current = context;
      await context.resume();
      const controller = createSoloController(room as never, createGuestSoloMonitor(context));
      roomRef.current = room;
      controllerRef.current = controller;
      applyPansRef.current(controller);
      return controller;
    })();
    try {
      return await joining.current;
    } catch (failure) {
      joining.current = null;
      throw failure;
    }
  }, [programId]);

  const apply = useCallback(
    async (next: SoloState) => {
      if (next.size === 0) {
        commit(NO_SOLO);
        await tearDown();
        return;
      }
      try {
        const controller = await ensure();
        commit(pruneSolo(next, presentRef.current));
        controller.setSolo(next, presentRef.current);
        setError(null);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Solo could not be started here.");
      }
    },
    [commit, ensure, tearDown],
  );

  const toggle = useCallback(
    (identity: string) => {
      // Created in the click, before any await, so the browser lets the monitor play.
      if (!contextRef.current) contextRef.current = newAudioContext();
      void apply(toggleSolo(soloRef.current, identity));
    },
    [apply],
  );

  const clear = useCallback(() => {
    void apply(clearSolo());
  }, [apply]);

  // Guests leaving the room drop their solo; the controller is told which guests are still here.
  useEffect(() => {
    if (controllerRef.current) controllerRef.current.refresh(present);
    const pruned = pruneSolo(soloRef.current, present);
    if (pruned !== soloRef.current) {
      commit(pruned);
      if (pruned.size === 0) void tearDown();
    }
  }, [present, commit, tearDown]);

  // A pan change, or a guest joining or leaving, is applied to the live monitor.
  useEffect(() => {
    if (controllerRef.current) applyPans(controllerRef.current);
  }, [applyPans]);

  // A local microphone change (mic opened or closed, headphones) re-applies mute to the monitor.
  useEffect(
    () =>
      subscribeLocalAudio(() => {
        controllerRef.current?.refresh(presentRef.current);
      }),
    [],
  );

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      void tearDown();
    };
  }, [tearDown]);

  return { soloed, error, toggle, clear };
}
