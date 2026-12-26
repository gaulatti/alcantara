/**
 * The version of the rotation the console holds, which every save sends: the backend refuses a save made from another
 * one. `null` until a load succeeds. A backend that gives no version leaves it `undefined`, and none is sent.
 */
export function createRotationVersion() {
  let held: string | null | undefined = null;
  // The versions this console's own saves started from, and what the last of them stored.
  const own = new Set<string>();
  let latest: string | undefined;
  // Saves made and not yet answered.
  let unanswered = 0;
  // Whether the backend plays a shuffle order of its own (gaulatti/alcantara#834), as its load said.
  let shuffleKeepsRows = false;
  let queue: Promise<unknown> = Promise.resolve();

  const read = (source: unknown): void => {
    if (!source || typeof source !== "object") return;
    const { songSequence, sequenceVersion, ...said } = source as {
      songSequence?: unknown;
      sequenceVersion?: unknown;
      shuffleKeepsRows?: unknown;
    };
    if (said.shuffleKeepsRows === true) shuffleKeepsRows = true;
    if (typeof sequenceVersion === "string") held = sequenceVersion;
    else if (songSequence !== undefined && held === null) held = undefined;
  };

  return {
    /** Takes the version from a load, a save's answer or a realtime message. */
    read,
    /** False until a load says so: then a shuffle is saved as the rows' order. */
    shuffleKeepsRows: () => shuffleKeepsRows,
    /**
     * Whether a save of this console's own is still on its way. While one is, the rotation on screen is ahead of what
     * the server last said: an answer or a realtime echo of an earlier save must not be drawn over it, or the picks
     * made since vanish from the list and the next click is built on the stale one.
     */
    pending: () => unanswered > 0,
    /** A load failed, or another program is shown: what the console holds was loaded from nowhere. */
    forget(): void {
      held = null;
      own.clear();
      latest = undefined;
      shuffleKeepsRows = false;
    },
    /**
     * Runs one save at a time. A save sends the version the console held when the edit was made, except that an edit
     * made before this console's own earlier save was answered follows that save.
     *
     * A version names what a rotation holds, so a Stop or a rotation that ran out brings back one this console already
     * saved from: with nothing unanswered, an edit follows no earlier save and sends the version it was made on.
     */
    save<T>(run: (version: string | null | undefined) => Promise<T>): Promise<T> {
      const made = held;
      if (unanswered === 0) {
        own.clear();
        latest = undefined;
      }
      unanswered += 1;
      const next = queue.then(async () => {
        const version =
          typeof made === "string" && own.has(made) ? latest : made;
        const answer = await run(version);
        const stored = (answer as { sequenceVersion?: unknown } | null)
          ?.sequenceVersion;
        if (typeof stored === "string" && typeof version === "string") {
          own.add(version);
          if (typeof made === "string") own.add(made);
          own.delete(stored);
          latest = stored;
        }
        return answer;
      });
      const answered = () => {
        unanswered -= 1;
      };
      queue = next.then(answered, answered);
      return next;
    },
  };
}
