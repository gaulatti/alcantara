import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchSimulcastLive, requestSimulcastAudio, SIMULCAST_OFF, type SimulcastLive } from '../services/simulcast';
import { canFeedLiveMp3, startLiveMp3Feed } from '../utils/liveMp3Feed';
import { getProgramAudioOutput, type ProgramAudioAttachment } from '../utils/programAudioOutput';

const POLL_MS = 5000;
const WATCH_MS = 1000;
/** The feed is live: once it stands still this long, it is opened again rather than resumed late. */
const STALL_MS = 6000;
const RETRY_MS = 2000;

function parseLive(value: unknown): SimulcastLive | null {
  if (!value || typeof value !== 'object') return null;
  const { radioProgramId, track } = value as Record<string, unknown>;
  if (typeof radioProgramId !== 'string' || !radioProgramId) return radioProgramId === null ? SIMULCAST_OFF : null;
  const song = track && typeof track === 'object' ? (track as Record<string, unknown>) : null;
  const text = (field: unknown) => (typeof field === 'string' ? field : '');
  return {
    radioProgramId,
    track: song ? { title: text(song.title), artist: text(song.artist), coverUrl: text(song.coverUrl) } : null,
  };
}

const same = (a: SimulcastLive, b: SimulcastLive) => JSON.stringify(a) === JSON.stringify(b);

/** The radio this program simulcasts and the song it has on: pushed by `simulcast_update`, and polled as the page's state is. */
export function useProgramSimulcast(programId: string) {
  const [live, setLive] = useState<SimulcastLive>(SIMULCAST_OFF);
  const apply = useCallback((value: unknown) => {
    const next = parseLive(value);
    if (next) setLive((current) => (same(current, next) ? current : next));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLive(SIMULCAST_OFF);
    const read = () =>
      fetchSimulcastLive(programId)
        .then((value) => {
          if (!cancelled) apply(value);
        })
        // The last good answer stands: a backend that restarts must not hand the program back to itself.
        .catch(() => undefined);
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [programId, apply]);

  return { live, apply };
}

/**
 * Plays the radio's program audio, bumpers included, on the page's song channel, so the mixer, the meters and fade to
 * black apply to it as to a song. A backend deploy ends the feed: the page plays from a reserve while it opens it again.
 * A browser that cannot keep one plays the feed as it comes, and opens it again when it ends, fails or stands still.
 */
export function useSimulcastAudio(programId: string, radioProgramId: string | null, volume: number): void {
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  useEffect(() => {
    if (!radioProgramId) return;
    let closed = false;
    let audio: HTMLAudioElement | null = null;
    let stopFeed: (() => void) | null = null;
    let attachment: ProgramAudioAttachment | null = null;
    let retry = 0;
    let position = 0;
    let movedAt = 0;

    const release = () => {
      const previous = audio;
      audio = null;
      stopFeed?.();
      stopFeed = null;
      attachment?.detach();
      attachment = null;
      if (!previous) return;
      previous.onended = null;
      previous.onerror = null;
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    };
    const again = () => {
      release();
      window.clearTimeout(retry);
      if (!closed) retry = window.setTimeout(() => void open(), RETRY_MS);
    };
    const open = async () => {
      try {
        const reserve = canFeedLiveMp3();
        const url = reserve ? '' : await requestSimulcastAudio(programId);
        if (closed) return;
        const next = new Audio();
        // Read in CORS mode, or the output bus would take silence from it.
        next.crossOrigin = 'anonymous';
        if (reserve) stopFeed = startLiveMp3Feed(next, () => requestSimulcastAudio(programId, true), again);
        else next.src = url;
        next.onended = again;
        next.onerror = again;
        audio = next;
        position = 0;
        movedAt = Date.now();
        hydrate();
        await next.play();
      } catch (error) {
        // A page no one touched may not start audio (an operator's preview): the watch tries again.
        if (!closed && !(error instanceof Error && error.name === 'AbortError')) again();
      }
    };
    /** Joins the output bus when it takes the element, else plays at the mixer's level itself. */
    const hydrate = () => {
      if (!audio) return;
      attachment ??= getProgramAudioOutput(programId)?.attachElement('song', audio) ?? null;
      if (!attachment) audio.volume = Math.max(0, Math.min(1, volumeRef.current));
    };
    const watch = window.setInterval(() => {
      if (!audio) return;
      hydrate();
      if (audio.currentTime !== position) {
        position = audio.currentTime;
        movedAt = Date.now();
      } else if (!stopFeed && Date.now() - movedAt > STALL_MS) again();
    }, WATCH_MS);
    void open();
    return () => {
      closed = true;
      window.clearInterval(watch);
      window.clearTimeout(retry);
      release();
    };
  }, [programId, radioProgramId]);
}
