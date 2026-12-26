import React, { Suspense, lazy } from 'react';
import type { GlobalTimeOverride } from '../utils/broadcastTime';
import type { ProgramRowPlan } from '../utils/programRow';
import { audioBus } from '../scenes/packagedScenes';

interface ModoItalianoProgramRowProps {
  plan: ProgramRowPlan;
  /** Scene metadata keyed by component type. */
  metadata: Record<string, any>;
  programId: string;
  timeOverride?: GlobalTimeOverride | null;
  songSequence?: unknown;
  /** How far the row stands above its usual place, to clear the news marquee. */
  bottomInset?: number;
}

const ProgramRow = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaProgramRow }));

/**
 * The audio bus a fake play hands the library row: no track ever plays, so the snapshot is the empty state
 * `getProgramAudioBusSnapshot` returns with no state. The identity is stable, as the real bus's is.
 */
const silentSnapshot = () => ({
  track: null,
  progress: 0,
  currentTimeMs: 0,
  durationMs: null,
  endedToken: '',
  isPlaying: false
});

export const silentAudioBus = {
  getSnapshot: (_programId: string) => silentSnapshot(),
  subscribe: (_programId: string, listener: (snapshot: ReturnType<typeof silentSnapshot>) => void) => {
    listener(silentSnapshot());
    return () => {
      // no-op
    };
  }
};

/**
 * Hands Giorgia's program row the stored settings of the scene's clock and chyron, as decided by
 * `resolveProgramRow`. The library reads them and draws the row.
 */
/**
 * A fake play (recipe step `fakePlay`): the scene's `fakePlay` (or the clock's `fakeSong`) is shown as the song now playing, with no audio
 * and no progress bar. No track plays, so it does not end by itself: it shows while the scene is on air.
 */
export function fakeSongSequence(clockProps: Record<string, any>): unknown | null {
  const fake = clockProps?.fakeSong;
  const artist = typeof fake?.artist === 'string' ? fake.artist.trim() : '';
  const title = typeof fake?.title === 'string' ? fake.title.trim() : '';
  if (!artist && !title) return null;
  const coverUrl = typeof fake.coverUrl === 'string' ? fake.coverUrl : '';
  return {
    mode: 'manual',
    items: [{ id: 'fake-play', kind: 'preset', artist, title, coverUrl }],
    activeItemId: 'fake-play'
  };
}

export const ModoItalianoProgramRow: React.FC<ModoItalianoProgramRowProps> = ({ plan, metadata, programId, timeOverride = null, songSequence, bottomInset = 0 }) => {
  const clockProps = metadata[plan.clockType] || {};
  const fake = fakeSongSequence({ fakeSong: metadata.fakePlay ?? clockProps.fakeSong });
  return (
    <Suspense fallback={null}>
      <ProgramRow
        programId={programId}
        timeOverride={timeOverride}
        songSequence={fake ?? songSequence}
        audioBus={fake ? silentAudioBus : audioBus}
        clockProps={fake ? { ...clockProps, showPlaybackProgress: false } : clockProps}
        chyronProps={metadata[plan.chyronType] || {}}
        bottomInset={bottomInset}
      />
    </Suspense>
  );
};
