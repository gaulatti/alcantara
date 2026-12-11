import React from 'react';
import { Player } from '@remotion/player';
import {
  ARTIST_BUMPER_DURATION_IN_FRAMES,
  ARTIST_BUMPER_FPS,
  ARTIST_BUMPER_HEIGHT,
  ARTIST_BUMPER_WIDTH,
  ARTIST_MINI_BUMPER_DURATION_IN_FRAMES,
  ArtistBumper,
  ArtistMiniBumper,
  type ArtistBumperProps
} from '@modoitaliano/giorgia/video';

interface ArtistBumperPlayerProps {
  inputProps: ArtistBumperProps;
  /** Plays Giorgia's mini bumper (artist only, no "In onda ora" card) instead of the full one. */
  mini?: boolean;
}

/**
 * Plays Giorgia's own artist bumper composition. Nothing about the bumper is
 * defined here: the timeline, layout and type all come from
 * `@modoitaliano/giorgia/video`, played the way Giorgia's Storybook plays it.
 */
export default function ModoItalianoGiorgiaArtistBumperPlayer({ inputProps, mini = false }: ArtistBumperPlayerProps) {
  return (
    <Player
      component={mini ? ArtistMiniBumper : ArtistBumper}
      inputProps={inputProps}
      acknowledgeRemotionLicense
      durationInFrames={mini ? ARTIST_MINI_BUMPER_DURATION_IN_FRAMES : ARTIST_BUMPER_DURATION_IN_FRAMES}
      fps={ARTIST_BUMPER_FPS}
      compositionWidth={ARTIST_BUMPER_WIDTH}
      compositionHeight={ARTIST_BUMPER_HEIGHT}
      autoPlay
      loop={false}
      // Hold the last frame (the "In onda ora" card, or the mini bumper's artist card) instead of jumping back to the first image.
      moveToBeginningWhenEnded={false}
      controls={false}
      clickToPlay={false}
      doubleClickToFullscreen={false}
      spaceKeyToPlayOrPause={false}
      // The bumper carries no audio; muted also lets it autoplay in any browser.
      initiallyMuted
      style={{ width: '100%', height: '100%' }}
    />
  );
}
