import { authFetch } from "./api";

export interface SongLabelsRow {
  songId: number;
  labelIds: string[];
}

export async function fetchSongLabels(): Promise<SongLabelsRow[]> {
  const response = await authFetch("/song-labels");
  if (!response.ok) {
    throw new Error(`Failed to load song labels: HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error("Invalid song labels response");
  }
  return payload as SongLabelsRow[];
}

/** Replaces the song's labels, in order; an empty list goes back to the artist's label. */
export async function saveSongLabels(
  songId: number,
  labelIds: string[],
): Promise<void> {
  const response = await authFetch("/song-labels", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ songId, labelIds }),
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;
    throw new Error(
      detail?.message ?? `Failed to save the song labels: HTTP ${response.status}`,
    );
  }
}
