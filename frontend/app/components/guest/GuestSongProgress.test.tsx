import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { songPosition } from "../../utils/songPosition";
import { GuestSongProgress, formatSongTime, guestSongView } from "./GuestSongProgress";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const song = (overrides: Record<string, unknown> = {}) => ({
  title: "Fictional Song",
  artist: "Fictional Artist",
  audioUrl: "https://media.example/song.mp3",
  currentTimeMs: 60_000,
  durationMs: 180_000,
  isPlaying: true,
  updatedAt: new Date(NOW - 5_000).toISOString(),
  ...overrides,
});

describe("song position", () => {
  it("is where the server saw it plus the time since", () => {
    expect(songPosition(song(), NOW)).toEqual({ positionMs: 65_000, durationMs: 180_000 });
  });

  it("is nothing when no song plays", () => {
    expect(songPosition(song({ isPlaying: false }), NOW)).toBeNull();
  });

  it("is nothing past the song's length: a stale 'playing' left after the song ended", () => {
    expect(songPosition(song({ updatedAt: new Date(NOW - 130_000).toISOString() }), NOW)).toBeNull();
    expect(songPosition(song({ currentTimeMs: 180_000, updatedAt: new Date(NOW).toISOString() }), NOW)).toBeNull();
  });

  it("keeps a song without a length (the router still plays it), and never counts an answer from the future", () => {
    expect(songPosition(song({ durationMs: null }), NOW)).toEqual({ positionMs: 65_000, durationMs: null });
    expect(songPosition(song({ updatedAt: new Date(NOW + 9_000).toISOString() }), NOW)).toEqual({ positionMs: 60_000, durationMs: 180_000 });
    expect(songPosition(song({ currentTimeMs: "x" }), NOW)).toBeNull();
  });
});

describe("the song a guest sees", () => {
  it("shows a playing song with its place", () => {
    expect(guestSongView(song(), NOW)).toEqual({ title: "Fictional Song", artist: "Fictional Artist", positionMs: 65_000, durationMs: 180_000 });
  });

  it("is hidden when not playing, without a length, or past the end", () => {
    expect(guestSongView(null, NOW)).toBeNull();
    expect(guestSongView(song({ isPlaying: false }), NOW)).toBeNull();
    expect(guestSongView(song({ durationMs: null }), NOW)).toBeNull();
    expect(guestSongView(song(), NOW + 120_000)).toBeNull();
  });

  it("writes times as minutes and seconds", () => {
    expect(formatSongTime(65_000)).toBe("1:05");
    expect(formatSongTime(180_000)).toBe("3:00");
    expect(formatSongTime(-5)).toBe("0:00");
  });
});

describe("the song line on the guest page", () => {
  let answers: Record<string, unknown>;
  let asked: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    asked = [];
    answers = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        asked.push(url);
        const path = Object.keys(answers).find((key) => url.endsWith(key));
        return path ? Response.json(answers[path]) : new Response(null, { status: 404 });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("shows title, artist and elapsed / total, moves between polls, and goes when the song ends", async () => {
    answers["/program/main/song-playback"] = song();
    render(<GuestSongProgress programId="main" />);
    await settle();
    expect(screen.getByText("Fictional Song · Fictional Artist")).toBeVisible();
    expect(screen.getByText("1:05 / 3:00")).toBeVisible();
    const bar = screen.getByRole("progressbar", { name: "Song progress" });
    expect(bar).toHaveAttribute("aria-valuenow", "65");
    expect(bar).toHaveAttribute("aria-valuemax", "180");

    // No new answer from the server (the same one each poll): the page still moves by its own clock.
    await settle(10_000);
    expect(screen.getByText("1:15 / 3:00")).toBeVisible();

    // The server still says "playing" after the end: the song is hidden.
    await settle(110_000);
    expect(screen.queryByTestId("guest-song")).toBeNull();
  });

  it("shows nothing when no song plays, and asks every two seconds", async () => {
    answers["/program/main/song-playback"] = song({ isPlaying: false });
    render(<GuestSongProgress programId="main" />);
    await settle();
    expect(screen.queryByTestId("guest-song")).toBeNull();
    const before = asked.filter((url) => url.endsWith("/song-playback")).length;
    await settle(4_000);
    expect(asked.filter((url) => url.endsWith("/song-playback")).length).toBe(before + 2);

    answers["/program/main/song-playback"] = song({ updatedAt: new Date(Date.now()).toISOString() });
    // Two seconds pass before the next poll reads it: the song is two seconds further on.
    await settle(2_000);
    expect(screen.getByText("1:02 / 3:00")).toBeVisible();
  });

  it("reads the radio's song while the show simulcasts a radio", async () => {
    answers["/program/tv/simulcast/live"] = { radioProgramId: "radio", track: null };
    answers["/program/radio/song-playback"] = song({ title: "Radio Song" });
    answers["/program/tv/song-playback"] = song({ isPlaying: false });
    render(<GuestSongProgress programId="tv" />);
    await settle();
    expect(screen.getByText("Radio Song · Fictional Artist")).toBeVisible();
    expect(asked.some((url) => url.endsWith("/program/tv/song-playback"))).toBe(false);

    // The simulcast ends: within its next check the show's own song is read again.
    answers["/program/tv/simulcast/live"] = { radioProgramId: null, track: null };
    await settle(10_000);
    expect(screen.queryByTestId("guest-song")).toBeNull();
    expect(asked.some((url) => url.endsWith("/program/tv/song-playback"))).toBe(true);
  });

  it("translates the labels and never the song's own title and artist", async () => {
    window.history.replaceState(null, "", "/guest/x?lang=es");
    answers["/program/main/song-playback"] = song({ title: "On air", artist: "Leave" });
    render(<GuestSongProgress programId="main" />);
    await settle();
    expect(screen.getByText("Suena ahora")).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "Avance de la canción" })).toBeVisible();
    expect(screen.getByText("On air · Leave")).toBeVisible();
  });
});
