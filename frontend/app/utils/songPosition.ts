// Where the program's song is now, from the public `GET /program/:programId/song-playback` answer. One rule for the
// return router (which plays the song in the guests' ears) and the guest page (which shows its progress), so the two
// cannot disagree.

export interface SongPlaybackAnswer {
  isPlaying?: unknown;
  currentTimeMs?: unknown;
  durationMs?: unknown;
  updatedAt?: unknown;
}

export interface SongPosition {
  positionMs: number;
  /** Null when the server gave no length. */
  durationMs: number | null;
}

/**
 * The position of a playing song: where the server last saw it, plus the time since. Null when no song plays, or when
 * the position is past the song's length: the server can go on saying "playing" after a song has ended.
 */
export function songPosition(playback: SongPlaybackAnswer, now: number = Date.now()): SongPosition | null {
  if (playback.isPlaying !== true) return null;
  const age = now - Date.parse(String(playback.updatedAt));
  const positionMs = Number(playback.currentTimeMs) + (Number.isFinite(age) && age > 0 ? age : 0);
  if (!Number.isFinite(positionMs)) return null;
  const length = Number(playback.durationMs);
  const durationMs = Number.isFinite(length) && length > 0 ? length : null;
  if (durationMs !== null && positionMs >= durationMs) return null;
  return { positionMs, durationMs };
}
