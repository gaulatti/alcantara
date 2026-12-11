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
}

const ProgramRow = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaProgramRow }));

/**
 * Hands Giorgia's program row the stored settings of the scene's clock and chyron, as decided by
 * `resolveProgramRow`. The library reads them and draws the row.
 */
/**
 * A fake play (recipe step `fakePlay`): the clock's `fakeSong` is shown as the song now playing, with no audio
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

export const ModoItalianoProgramRow: React.FC<ModoItalianoProgramRowProps> = ({ plan, metadata, programId, timeOverride = null, songSequence }) => {
  const clockProps = metadata[plan.clockType] || {};
  const fake = fakeSongSequence(clockProps);
  return (
    <Suspense fallback={null}>
      <ProgramRow
        programId={programId}
        timeOverride={timeOverride}
        songSequence={fake ?? songSequence}
        audioBus={fake ? undefined : audioBus}
        clockProps={fake ? { ...clockProps, showPlaybackProgress: false } : clockProps}
        chyronProps={metadata[plan.chyronType] || {}}
      />
    </Suspense>
  );
};
