import { useEffect, useRef, useState } from 'react';
import { loadPreloadedProgramGalleries, type GalleryFeed } from '../utils/gallerySlideshow';
import { Slideshow } from '../components/Slideshow';

const frames = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#11253d"/><text x="960" y="540" fill="#f5eee3" font-family="sans-serif" font-size="104" text-anchor="middle">ROMA I</text></svg>`,
  `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#672b24"/><text x="960" y="540" fill="#f5eee3" font-family="sans-serif" font-size="104" text-anchor="middle">ROMA II</text></svg>`,
  `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#294c3a"/><text x="960" y="540" fill="#f5eee3" font-family="sans-serif" font-size="104" text-anchor="middle">ROMA III</text></svg>`
].map((svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);

export type GalleryFixtureState = 'empty' | 'growing' | 'unreachable';

// Local CMS fixture: no newsroom or external service is needed to exercise the feed path.
export function FollowedGalleryFixture({ state }: { state: GalleryFixtureState }) {
  const [feed, setFeed] = useState<GalleryFeed | null>(null);
  const activated = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const read: typeof fetch = async () => {
      if (state === 'unreachable') throw new Error('Fixture CMS unreachable');
      const photos = state === 'empty' ? [] : frames.slice(1).map((url, id) => ({ id, url }));
      return new Response(JSON.stringify({ feeds: [{
        url: 'https://fixture.example/mediathek/Fixture', galleryId: 'Fixture',
        name: 'Followed gallery fixture', state: 'open', photos, photoCount: photos.length,
        fetchedAt: '2027-01-01T00:00:00Z',
      }] }), { status: 200 });
    };
    void loadPreloadedProgramGalleries('fixture', read).then(feeds => {
      if (cancelled) return;
      if (feeds[0].photos.length) activated.current = true;
      setFeed(feeds[0]);
    }).catch(() => { /* As on program, a failed read leaves the last successful feed on air. */ });
    return () => { cancelled = true; };
  }, [state]);
  const galleryImages = feed && (feed.photos.length || activated.current)
    ? feed.photos.map(photo => photo.url) : undefined;
  return <div data-gallery-state={state} style={{ position: 'absolute', inset: 0 }}>
    <Slideshow images={[frames[0]]} galleryImages={galleryImages} intervalMs={2000} transitionMs={500} kenBurns={false} />
  </div>;
}

export default function SlideshowFixture() {
  const [galleryState, setGalleryState] = useState<GalleryFixtureState | null>(null);
  return (
    <main className='relative overflow-hidden bg-black' style={{ width: '1920px', height: '1080px' }} data-visual-fixture='slideshow-preload'>
      {galleryState === null
        ? <Slideshow images={frames} intervalMs={2000} transitionMs={500} kenBurns={false} />
        : <FollowedGalleryFixture state={galleryState} />}
      <nav aria-label='Gallery fixture states' style={{ position: 'absolute', zIndex: 10 }}>
        <button onClick={() => setGalleryState(null)}>Manual</button>
        {(['empty', 'growing', 'unreachable'] as const).map(state =>
          <button key={state} onClick={() => setGalleryState(state)}>{state}</button>)}
      </nav>
    </main>
  );
}
