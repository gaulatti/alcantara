import { MARQUEE_HEIGHT_PX, ModoItalianoGiorgiaHeadlines, ModoItalianoGiorgiaMarquee, programBrand, useModoItalianoNews } from '../program/sceneLibrary';
import { normalizeSceneComponentTypes } from '../utils/programRow';
import type { GlobalTimeOverride } from '../utils/broadcastTime';
import type { SimulcastLive } from '../services/simulcast';

/** How far the now-playing row moves up to clear the marquee: the band, less the margin the row already has below it. */
export const NEWS_ROW_INSET_PX = MARQUEE_HEIGHT_PX - 16;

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
}

/**
 * The news over the simulcast's pictures: the marquee on the slideshow and, from the top of the hour, the headlines over
 * either picture in its place. It lives outside the scenes, so a song change neither restarts nor uncovers it.
 */
export function SimulcastNews({ programId, news, scene, song, timeOverride }: SimulcastNewsProps) {
  if (!news.items.length) return null;
  const picture = simulcastPicture(scene);
  const headline = picture ? news.headline : null;
  return (
    <div data-simulcast-news className='pointer-events-none absolute inset-0 overflow-hidden' style={{ zIndex: 2 }}>
      <ModoItalianoGiorgiaMarquee items={news.items} show={picture === 'slideshow' && headline === null} />
      <ModoItalianoGiorgiaHeadlines programId={programId} items={news.items} index={headline} song={song} timeOverride={timeOverride} />
    </div>
  );
}
