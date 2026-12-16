/**
 * A silent copy of a playing file that the meter reads.
 *
 * Program audio plays from the asset bucket, another origin than the page, without a CORS mode, so
 * Web Audio cannot read it and the meter stayed flat. The playing element is never touched: routing
 * it through Web Audio would change how it sounds (Chrome outputs silence from a muted element
 * routed that way). Instead a second element loads the same file in CORS mode (the bucket answers
 * CORS for the Alcántara origins) and feeds only an analyser, never the speakers. It follows the
 * playing element: play, pause, seek, loop and volume.
 */

/** How far the copy may drift from the playing element, in seconds, before it is moved back. */
export const SHADOW_DRIFT_SECONDS = 0.25;

const FOLLOWED_EVENTS = ['play', 'playing', 'pause', 'seeked', 'ended', 'emptied', 'timeupdate', 'volumechange'] as const;

export interface ShadowMeter {
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  /** Stops the copy and lets go of the playing element. */
  stop: () => void;
}

export function createMeteredAudio(url: string): HTMLAudioElement {
  // Not `new Audio()`: the copy is a plain element of its own, never one of the program's players.
  const audio = document.createElement('audio');
  audio.crossOrigin = 'anonymous';
  audio.preload = 'auto';
  audio.src = url;
  return audio;
}

export function attachShadowMeter(audio: HTMLAudioElement, context: AudioContext): ShadowMeter | null {
  const url = audio.currentSrc || audio.src;
  if (!url) {
    return null;
  }
  const shadow = createMeteredAudio(url);
  shadow.loop = audio.loop;
  const source = context.createMediaElementSource(shadow);
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.78;
  // Only to the analyser: the copy is never heard.
  source.connect(analyser);

  let stopped = false;
  const follow = () => {
    if (stopped) {
      return;
    }
    shadow.loop = audio.loop;
    shadow.volume = audio.muted ? 0 : audio.volume;
    if (audio.paused || audio.ended) {
      if (!shadow.paused) {
        try {
          shadow.pause();
        } catch {
          // an element that cannot pause has nothing playing
        }
      }
      return;
    }
    if (Math.abs(shadow.currentTime - audio.currentTime) > SHADOW_DRIFT_SECONDS) {
      try {
        shadow.currentTime = audio.currentTime;
      } catch {
        // not seekable yet; the next event tries again
      }
    }
    if (shadow.paused) {
      try {
        void shadow.play()?.catch?.(() => {
          // a copy that cannot play leaves the meter flat, never the program
        });
      } catch {
        // same: the meter stays flat
      }
    }
  };
  FOLLOWED_EVENTS.forEach((name) => audio.addEventListener(name, follow));
  follow();

  return {
    source,
    analyser,
    stop: () => {
      if (stopped) {
        return;
      }
      stopped = true;
      FOLLOWED_EVENTS.forEach((name) => audio.removeEventListener(name, follow));
      try {
        shadow.pause();
      } catch {
        // nothing playing
      }
      shadow.removeAttribute('src');
      try {
        source.disconnect();
      } catch {
        // already disconnected
      }
    }
  };
}
