import { Button, Select } from "@gaulatti/bleecker";
import { useEffect, useState } from "react";
import { fetchAllMediaLabels } from "../services/mediaLabels";
import { fetchSongLabels, saveSongLabels } from "../services/songLabels";

interface LabelOption {
  id: string;
  name: string;
  assetCount: number;
}

const ADD = "";
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const describe = (label: LabelOption) =>
  `${label.name} (${label.assetCount} ${label.assetCount === 1 ? "image" : "images"})`;

/**
 * The media labels of one song, in order: a duet carries one per artist, and the slideshow and the
 * artist bumper take a picture from each in turn. With none, the song uses its artist's label.
 */
export function SongLabelsField({ songId }: { songId: number }) {
  const [labels, setLabels] = useState<LabelOption[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchAllMediaLabels<LabelOption>(), fetchSongLabels()])
      .then(([loadedLabels, rows]) => {
        if (cancelled) return;
        const own = rows.find((row) => row.songId === songId)?.labelIds ?? [];
        setChosen(own);
        setSaved(own);
        setLabels(loadedLabels);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(errorText(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [songId]);

  const save = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      await saveSongLabels(songId, chosen);
      setSaved(chosen);
      setNotice(
        chosen.length
          ? "Song labels saved."
          : "Song labels removed. This song uses its artist's label.",
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-sand/30 bg-sand/5 p-3">
      <p className="text-sm font-semibold text-text-primary">Song labels</p>
      <p className="text-xs text-text-secondary">
        For this song only, instead of the artist label. For a duet, add one per
        artist: their pictures alternate.
      </p>
      {chosen.length ? (
        <ul aria-label="Song labels" className="flex flex-wrap gap-2">
          {chosen.map((id) => {
            const label = labels?.find((option) => option.id === id);
            const name = label?.name ?? id;
            return (
              <li key={id} className="flex items-center gap-1 text-sm">
                <span>{label ? describe(label) : id}</span>
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={`Remove ${name}`}
                  onClick={() =>
                    setChosen((current) => current.filter((item) => item !== id))
                  }
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="flex-1">
          <Select
            aria-label="Add a song label"
            value={ADD}
            disabled={labels === null}
            onChange={(id) => {
              if (id !== ADD) setChosen((current) => [...current, id]);
            }}
            options={[
              { value: ADD, label: "Add a label…" },
              ...(labels ?? [])
                .filter((label) => !chosen.includes(label.id))
                .map((label) => ({ value: label.id, label: describe(label) })),
            ]}
          />
        </div>
        <Button
          type="button"
          variant="secondary"
          disabled={
            labels === null ||
            saving ||
            JSON.stringify(chosen) === JSON.stringify(saved)
          }
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save song labels"}
        </Button>
      </div>
      {notice ? (
        <p role="status" className="text-xs text-text-secondary">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-terracotta">
          {error}
        </p>
      ) : null}
    </div>
  );
}
