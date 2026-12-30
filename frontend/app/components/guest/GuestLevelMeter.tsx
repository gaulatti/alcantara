// One level meter for the whole guest page: the guest's own microphone, each other caller, and the studio sound. A
// horizontal bar that rises at once and falls slowly; green, amber near the top, red at clipping. All the meters on
// the page are moved by one animation loop at about 15 pictures a second, written straight to the page: React draws
// nothing per frame. A muted source reads zero and says so with an icon and a word, never by colour alone.

import { MicOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { tr } from "./guestI18n";

/** About 15 updates a second. */
export const METER_FRAME_MS = 66;
/** How far a meter falls per update: from full to empty in under a second. */
const RELEASE = 0.08;
/** Amber from here (-9 dB on the -60 dB scale), red from here (-1.5 dB). */
const HOT = 0.85;
const CLIP = 0.975;

export type MeterZone = "ok" | "hot" | "clip";

export function meterZone(level: number): MeterZone {
  return level >= CLIP ? "clip" : level >= HOT ? "hot" : "ok";
}

/** The level a meter shows next: up at once, down by a step. A level that is not a number is silence. */
export function smoothedLevel(shown: number, read: number): number {
  const level = Number.isFinite(read) ? Math.min(1, Math.max(0, read)) : 0;
  return level >= shown ? level : Math.max(level, shown - RELEASE);
}

// Every meter on the page, moved by one loop that runs only while there is a meter.
const meters = new Set<() => void>();
let frame = 0;
let lastTick = 0;
const later = (step: (now: number) => void): number =>
  typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame(step) : window.setTimeout(() => step(Date.now()), METER_FRAME_MS);
const cancel = (id: number) => (typeof window.cancelAnimationFrame === "function" ? window.cancelAnimationFrame(id) : window.clearTimeout(id));

function loop(now: number) {
  if (now - lastTick >= METER_FRAME_MS) {
    lastTick = now;
    for (const tick of meters) tick();
  }
  frame = meters.size ? later(loop) : 0;
}

function register(tick: () => void): () => void {
  meters.add(tick);
  if (!frame) {
    // A loop that starts again owes nothing to the last one's clock.
    lastTick = Number.NEGATIVE_INFINITY;
    frame = later(loop);
  }
  return () => {
    meters.delete(tick);
    if (!meters.size && frame) {
      cancel(frame);
      frame = 0;
    }
  };
}

/** How many meters the loop is moving, and whether it runs: for the tests. */
export const meterLoop = () => ({ meters: meters.size, running: frame !== 0 });

export function GuestLevelMeter({
  read,
  label,
  muted = false,
  showMuted = true,
  className = "w-24",
}: {
  /** 0 to 1, asked on every update. It must be cheap and must not throw. */
  read: () => number;
  /** What this meter measures, for a screen reader. */
  label: string;
  muted?: boolean;
  /** Whether the meter itself says "Muted"; off where the control beside it already does. */
  showMuted?: boolean;
  className?: string;
}) {
  const meter = useRef<HTMLDivElement | null>(null);
  const bar = useRef<HTMLDivElement | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  useEffect(() => {
    let shown = 0;
    let written = -1;
    return register(() => {
      shown = mutedRef.current ? 0 : smoothedLevel(shown, readRef.current());
      const percent = Math.round(shown * 100);
      if (percent === written) return;
      written = percent;
      if (bar.current) {
        bar.current.style.width = `${percent}%`;
        bar.current.dataset.zone = meterZone(shown);
      }
      meter.current?.setAttribute("aria-valuenow", String(percent));
    });
  }, []);

  return (
    <div className="flex items-center gap-1.5">
      {muted && showMuted ? (
        <span className="flex items-center gap-1 text-xs font-semibold text-white">
          <MicOff size={12} aria-hidden="true" />
          {tr("Muted")}
        </span>
      ) : null}
      <div
        ref={meter}
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={0}
        aria-valuetext={muted ? tr("Muted") : undefined}
        data-muted={muted ? "true" : undefined}
        className={`h-1.5 overflow-hidden rounded-full bg-white/20 ${className}`}
      >
        <div
          ref={bar}
          aria-hidden="true"
          data-zone="ok"
          className="h-full rounded-full bg-emerald-400 data-[zone=hot]:bg-amber-400 data-[zone=clip]:bg-red-500"
          style={{ width: "0%" }}
        />
      </div>
    </div>
  );
}
