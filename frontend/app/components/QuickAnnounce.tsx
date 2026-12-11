import { Megaphone } from "lucide-react";
import { useState } from "react";
import { Button, Input } from "@gaulatti/bleecker";

/**
 * Announce now: one field and one button for the operator on air. Type the artist, press Enter: their
 * bumper plays at once, from the rundown if they are in it, else as a new use added on the spot.
 */
export function QuickAnnounce({
  onAnnounce,
}: {
  onAnnounce: (artist: string) => Promise<void>;
}) {
  const [artist, setArtist] = useState("");
  const [busy, setBusy] = useState(false);
  const name = artist.trim();

  const announce = async () => {
    if (!name || busy) return;
    setBusy(true);
    try {
      await onAnnounce(name);
      setArtist("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex items-center gap-2"
      aria-label="Announce now"
      onSubmit={(event) => {
        event.preventDefault();
        void announce();
      }}
    >
      <Input
        aria-label="Artist to announce"
        placeholder="Artist to announce now"
        value={artist}
        onChange={(event) => setArtist(event.target.value)}
      />
      <Button type="submit" variant="primary" disabled={!name || busy}>
        <Megaphone size={14} />
        Announce now
      </Button>
    </form>
  );
}
