// The song the show is playing, for a guest in the call: its title, artist and how far it is. Read from the public
// `GET /program/:programId/song-playback`. A television show that simulcasts a radio plays the radio's song, so the
// radio is asked instead (`GET /program/:programId/simulcast/live`, public too, names it).

import { useEffect, useState } from "react";
import { apiUrl } from "../../utils/apiBaseUrl";
import { songPosition, type SongPlaybackAnswer } from "../../utils/songPosition";
import { tr } from "./guestI18n";

export const SONG_POLL_MS = 2_000;
/** The simulcast is asked on every fifth song poll: it changes rarely. */
const SIMULCAST_EVERY = 5;

export interface GuestSongAnswer extends SongPlaybackAnswer {
  title?: unknown;
  artist?: unknown;
}

export interface GuestSongView {
  title: string;
  artist: string;
  positionMs: number;
  durationMs: number;
}

/**
 * What to show at `now`, or null for nothing: no song playing, no length to measure against, or a position past the
 * song's end (the server can leave "playing" on after a song ends).
 */
export function guestSongView(playback: GuestSongAnswer | null, now: number): GuestSongView | null {
  if (!playback) return null;
  const at = songPosition(playback, now);
  if (!at || at.durationMs === null) return null;
  return {
    title: typeof playback.title === "string" ? playback.title.trim() : "",
    artist: typeof playback.artist === "string" ? playback.artist.trim() : "",
    positionMs: at.positionMs,
    durationMs: at.durationMs,
  };
}

/** 83000 → "1:23". */
export function formatSongTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** One compact line. The title and artist are what is on air: they are shown as given, never translated. */
export function GuestSongLine({ song }: { song: GuestSongView }) {
  const name = [song.title, song.artist].filter(Boolean).join(" · ");
  const percent = Math.min(100, Math.max(0, (song.positionMs / song.durationMs) * 100));
  return (
    <div data-testid="guest-song" className="mb-2 flex items-center gap-3 rounded-lg border border-white/15 bg-zinc-900 px-3 py-1.5 text-sm">
      <span className="shrink-0 text-xs font-semibold uppercase tracking-widest text-sky-300">{tr("Now playing")}</span>
      {name ? (
        <span className="min-w-0 flex-1 truncate font-semibold" translate="no" title={name}>
          {name}
        </span>
      ) : null}
      <div
        role="progressbar"
        aria-label={tr("Song progress")}
        aria-valuemin={0}
        aria-valuemax={Math.round(song.durationMs / 1000)}
        aria-valuenow={Math.round(song.positionMs / 1000)}
        aria-valuetext={`${formatSongTime(song.positionMs)} / ${formatSongTime(song.durationMs)}`}
        className={`h-1.5 overflow-hidden rounded-full bg-white/15 ${name ? "w-20 shrink-0 sm:w-48" : "flex-1"}`}
      >
        <div className="h-full rounded-full bg-sky-300 transition-[width] duration-500 ease-linear" style={{ width: `${percent}%` }} />
      </div>
      <span className="shrink-0 tabular-nums text-xs text-white/80">
        {formatSongTime(song.positionMs)} / {formatSongTime(song.durationMs)}
      </span>
    </div>
  );
}

/** Asks every two seconds and moves by itself between answers. Shows nothing when no song plays. */
export function GuestSongProgress({ programId }: { programId: string }) {
  const [playback, setPlayback] = useState<GuestSongAnswer | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!programId) return;
    let cancelled = false;
    let busy = false;
    let asked = 0;
    // The program whose song this is: the radio while the show simulcasts one, else the show itself.
    let source = programId;
    const read = async () => {
      if (busy) return;
      busy = true;
      try {
        if (asked++ % SIMULCAST_EVERY === 0) {
          try {
            const live = await fetch(apiUrl(`/program/${encodeURIComponent(programId)}/simulcast/live`));
            if (live.ok) {
              const radio = ((await live.json()) as { radioProgramId?: unknown } | null)?.radioProgramId;
              source = typeof radio === "string" && radio ? radio : programId;
            }
          } catch {
            // The last known source stays.
          }
        }
        const response = await fetch(apiUrl(`/program/${encodeURIComponent(source)}/song-playback`));
        if (!response.ok || cancelled) return;
        const answer = (await response.json()) as GuestSongAnswer | null;
        if (cancelled) return;
        setPlayback(answer);
        setNow(Date.now());
      } catch {
        // The last answer stays: the position rule hides the song by itself when it reaches its end.
      } finally {
        busy = false;
      }
    };
    void read();
    const poll = window.setInterval(() => void read(), SONG_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [programId]);

  const playing = playback?.isPlaying === true;
  useEffect(() => {
    if (!playing) return;
    const tick = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(tick);
  }, [playing]);

  const song = guestSongView(playback, now);
  return song ? <GuestSongLine song={song} /> : null;
}
