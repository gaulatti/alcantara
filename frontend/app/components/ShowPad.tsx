import { Play } from "lucide-react";
import type { FlightCue } from "../models/broadcast";

/**
 * Show pad: the rundown as the operator runs it on air, one button per moment and nothing to edit.
 * A moment is a "Hold until Go" cue: its label names what comes next ("Go: Petit – Sei tu",
 * "Go: back to cameras"). One press plays from it at once, like that cue's Play now.
 */

export interface ShowPadMoment {
  cueId: string;
  index: number;
  name: string;
}

/** Every Hold until Go of the rundown, named by its label without the "Go:" prefix. */
export function showPadMoments(items: FlightCue[]): ShowPadMoment[] {
  const moments: ShowPadMoment[] = [];
  items.forEach((cue, index) => {
    if (cue.kind !== "waitForGo") return;
    const bare = (cue.label ?? "").replace(/^\s*go\s*:\s*/i, "").trim();
    const name = bare ? bare[0].toLocaleUpperCase() + bare.slice(1) : `Cue ${index + 1}`;
    moments.push({ cueId: cue.id, index, name });
  });
  return moments;
}

/** The moment on air: the last one at or before the active cue, or null when nothing runs. */
export function onAirMomentId(moments: ShowPadMoment[], activeIndex: number): string | null {
  let found: string | null = null;
  for (const moment of moments) {
    if (moment.index > activeIndex) break;
    found = moment.cueId;
  }
  return found;
}

export function ShowPad({
  items,
  activeIndex,
  onPlay,
}: {
  items: FlightCue[];
  /** The running cue, or -1 when the rundown is stopped. */
  activeIndex: number;
  onPlay: (cueId: string, name: string) => void;
}) {
  const moments = showPadMoments(items);
  if (!moments.length) return null;
  const onAir = onAirMomentId(moments, activeIndex);
  return (
    <section
      aria-label="Show pad"
      className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4"
    >
      <h2 className="mb-1 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        Show pad
      </h2>
      <p className="mb-3 text-xs text-zinc-500">One press puts it on air.</p>
      <div className="grid gap-2">
        {moments.map((moment) => {
          const live = moment.cueId === onAir;
          return (
            <button
              key={moment.cueId}
              type="button"
              aria-label={`On air now: ${moment.name}`}
              aria-current={live ? "true" : undefined}
              onClick={() => onPlay(moment.cueId, moment.name)}
              className={`flex w-full items-center gap-3 rounded-lg px-4 py-3 text-left text-base font-semibold transition-colors ${
                live
                  ? "bg-red-600 text-white ring-2 ring-red-400"
                  : "bg-zinc-800 text-zinc-100 hover:bg-sky-600"
              }`}
            >
              <Play size={16} className="shrink-0" />
              <span className="flex-1">{moment.name}</span>
              {live ? (
                <span className="rounded bg-white/20 px-2 py-0.5 text-xs uppercase">On air</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}
