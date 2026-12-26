import { useEffect, useRef, useState, type RefObject } from 'react';
import { MARQUEE_HEIGHT_PX, ModoItalianoGiorgiaHeadlines, ModoItalianoGiorgiaMarquee, programBrand, useModoItalianoNews } from '../program/sceneLibrary';
import { normalizeSceneComponentTypes } from '../utils/programRow';
import type { GlobalTimeOverride } from '../utils/broadcastTime';
import type { SceneTransitionPreset } from '../utils/sceneTransitions';
import type { SimulcastLive } from '../services/simulcast';
import { SceneTransitionOverlay } from './SceneTransitionOverlay';

/** How far the now-playing row moves up to clear the marquee: the band, less the margin the row already has below it. */
export const NEWS_ROW_INSET_PX = MARQUEE_HEIGHT_PX - 16;

/** The longest the last headline waits for a new song's slideshow; its bumper is on for about 12 s. */
const HOLD_MS = 20_000;

type SceneLike = { layout: { componentType: string } } | null;

/** Which of the simulcast's two pictures a scene is; an operator's other scenes are neither, and carry no news. */
export function simulcastPicture(scene: SceneLike): 'bumper' | 'slideshow' | null {
  if (!scene) return null;
  const components = normalizeSceneComponentTypes(scene.layout.componentType.split(',').map((type) => type.trim()));
  if (components.includes('modoitaliano-giorgia-artist-bumper')) return 'bumper';
  return components.includes('slideshow') ? 'slideshow' : null;
}

/** The site's stories, while a ModoItaliano program simulcasts a radio. */
export function useSimulcastNews(programId: string, simulcasting: boolean) {
  return useModoItalianoNews(simulcasting && programBrand(programId) === 'modoitaliano');
}

interface SimulcastNewsProps {
  programId: string;
  news: ReturnType<typeof useSimulcastNews>;
  /** The scene on air. */
  scene: SceneLike;
  song: SimulcastLive['track'];
  timeOverride: GlobalTimeOverride | null;
  /** What covers the picture as the headlines come on and go off. */
  transition: SceneTransitionPreset;
  /** Set while the headlines cover the picture, when a change between the simulcast's pictures needs no transition. */
  covering: RefObject<boolean>;
}

/**
 * The headlines as they are taken to air. The transition starts when they are due and they change at its cut point, while
 * it covers the picture; every story waits the same, so each keeps its full time. The stories are taken with the headline,
 * since the site's new ones come in the moment the headlines are over.
 *
 * When the time of the last one ends over a song's bumper, it stays until the slideshow is on: one transition then goes
 * to the new song, instead of one to the rest of the bumper and another out of it.
 */
function useHeadlinesTake(news: ReturnType<typeof useSimulcastNews>, picture: ReturnType<typeof simulcastPicture>, transition: SceneTransitionPreset) {
  const { items, headline } = news;
  const [taken, setTaken] = useState({ items, headline });
  const [playing, setPlaying] = useState<{ sequence: number; preset: SceneTransitionPreset } | null>(null);
  const preset = useRef(transition);
  preset.current = transition;
  const wasDue = useRef(headline !== null);
  const [heldTooLong, setHeldTooLong] = useState(false);
  const held = headline === null && wasDue.current && picture === 'bumper' && !heldTooLong;
  const due = headline !== null || held;

  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(() => setTaken({ items, headline }), preset.current.cutPointMs);
    return () => window.clearTimeout(timer);
  }, [items, headline, held]);

  useEffect(() => {
    setHeldTooLong(false);
    if (!held) return;
    const timer = window.setTimeout(() => setHeldTooLong(true), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [held]);

  useEffect(() => {
    if (wasDue.current === due) return;
    wasDue.current = due;
    setPlaying((last) => ({ sequence: (last?.sequence ?? 0) + 1, preset: preset.current }));
  }, [due]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => setPlaying(null), playing.preset.durationMs);
    return () => window.clearTimeout(timer);
  }, [playing]);

  return { taken, playing };
}

/**
 * The news over the simulcast's pictures: the marquee on the slideshow and, from the top of the hour, the headlines over
 * either picture in its place. It lives outside the scenes, so a song change neither restarts nor uncovers it.
 */
export function SimulcastNews({ programId, news, scene, song, timeOverride, transition, covering }: SimulcastNewsProps) {
  const picture = simulcastPicture(scene);
  const { taken, playing } = useHeadlinesTake(news, picture, transition);
  const headline = picture && news.items.length ? taken.headline : null;
  useEffect(() => {
    covering.current = headline !== null;
    return () => {
      covering.current = false;
    };
  }, [covering, headline]);
  if (!news.items.length) return null;
  return (
    <div data-simulcast-news className='pointer-events-none absolute inset-0 overflow-hidden' style={{ zIndex: 2 }}>
      <ModoItalianoGiorgiaMarquee items={news.items} show={picture === 'slideshow' && headline === null} />
      <ModoItalianoGiorgiaHeadlines programId={programId} items={taken.items} index={headline} song={song} timeOverride={timeOverride} />
      {picture && playing ? <SceneTransitionOverlay key={playing.sequence} transition={playing.preset} /> : null}
    </div>
  );
}
