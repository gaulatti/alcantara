import React, { Suspense, lazy } from 'react';
import { getProgramAudioBusSnapshot, subscribeProgramAudioBus } from '../utils/programAudioBus';
import { getProgramOutputFrequencies, getProgramOutputSignal } from '../utils/programInstantSignal';
import { fetchSongCatalog } from '../services/songs';
import type {
  ModoItalianoBracketProps,
  ModoItalianoGiorgiaChyronProps,
  ModoItalianoPodcastPlayerProps,
  ModoItalianoGiorgiaClockProps,
} from '@modoitaliano/giorgia/scenes';

// The program's video player is the brand package's, like every other on-air renderer here.
export { VideoStream } from '@modoitaliano/giorgia/scenes';

/**
 * The on-air scene renderers are @modoitaliano/giorgia's (gaulatti/alcantara#382, #391). This
 * module only loads the package when a scene is on screen and supplies what the library cannot
 * know: this app's program audio bus for the clocks and its song catalog for the bracket. No
 * renderer component lives in this app; `scenes/noLocalRenderers.test.ts` keeps it that way.
 */

/** The clocks and the podcast player read the playing song (and its level) through this; the identity is stable on purpose. */
export const audioBus = {
  getSnapshot: getProgramAudioBusSnapshot,
  subscribe: subscribeProgramAudioBus,
  getSignal: getProgramOutputSignal,
  getFrequencies: getProgramOutputFrequencies
};

const Chyron = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaChyron }));
const Clock = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaClock }));
const PodcastPlayer = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaPodcastPlayer }));
const Bracket = lazy(async () => ({ default: (await import('@modoitaliano/giorgia/scenes')).ModoItalianoGiorgiaBracket }));

export function ModoItalianoGiorgiaChyron(props: ModoItalianoGiorgiaChyronProps) {
  return (
    <Suspense fallback={null}>
      <Chyron {...props} />
    </Suspense>
  );
}

export function ModoItalianoGiorgiaClock(props: Omit<ModoItalianoGiorgiaClockProps, 'audioBus'>) {
  return (
    <Suspense fallback={null}>
      <Clock {...props} audioBus={audioBus} />
    </Suspense>
  );
}

/** With no audio file of its own, the player shows the program bus: the file plays there as a song, across scenes. */
export function ModoItalianoGiorgiaPodcastPlayer(props: Omit<ModoItalianoPodcastPlayerProps, 'audioBus'>) {
  return (
    <Suspense fallback={null}>
      <PodcastPlayer {...props} audioBus={audioBus} />
    </Suspense>
  );
}

export function ModoItalianoBracket(props: Omit<ModoItalianoBracketProps, 'loadSongCatalog'>) {
  return (
    <Suspense fallback={null}>
      <Bracket {...props} loadSongCatalog={fetchSongCatalog} />
    </Suspense>
  );
}
