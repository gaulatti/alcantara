import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { GalleryRotation } from '../utils/gallerySlideshow';
import { useProgramWidgets, type ProgramWidgets } from '../program/sceneLibrary';

// Program output: the brand package's widget, never Bleecker's.
export function Slideshow({ galleryImages, ...props }: ComponentProps<ProgramWidgets['Slideshow']> & { galleryImages?: string[] }) {
  const { Slideshow: Widget } = useProgramWidgets();
  return galleryImages !== undefined ? <GallerySlideshow {...props} images={galleryImages} /> : <Widget {...props} />;
}


function GallerySlideshow({ images, intervalMs, transitionMs, shuffle, fitMode, kenBurns }: ComponentProps<ProgramWidgets['Slideshow']> & { images: string[] }) {
  const rotation = useRef(new GalleryRotation());
  const [frame, setFrame] = useState<{ current: string | null; leaving: string | null; ready: boolean }>({ current: null, leaving: null, ready: false });
  const key = images.join('\n');
  useEffect(() => {
    const current = rotation.current.update(images);
    setFrame(previous => previous.current === current ? previous : { current, leaving: previous.ready ? previous.current : previous.leaving, ready: current === null });
  }, [key]);
  const duration = Math.max(1000, Math.min(60000, Number(intervalMs) || 5000));
  const fade = Math.max(100, Math.min(5000, Number(transitionMs) || 900));
  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = rotation.current.advance(shuffle === true);
      setFrame(previous => previous.current === current ? previous : { current, leaving: previous.ready ? previous.current : previous.leaving, ready: current === null });
    }, duration);
    return () => window.clearInterval(timer);
  }, [duration, shuffle]);
  // Keep the outgoing DOM node until its fade completes, including when a feed removes it.
  useEffect(() => {
    if (!frame.leaving || !frame.ready) return;
    const timer = window.setTimeout(() => setFrame(previous => ({ ...previous, leaving: null })), fade);
    return () => window.clearTimeout(timer);
  }, [frame.current, frame.ready, fade]);
  const { Slideshow: Widget } = useProgramWidgets();
  return <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', isolation: 'isolate' }}>
    {[frame.leaving, frame.current].filter((url): url is string => Boolean(url)).map(url =>
      <div key={url} onLoadCapture={() => {
        if (url === frame.current) setFrame(previous => previous.ready ? previous : { ...previous, ready: true });
      }} style={{ position: 'absolute', inset: 0, opacity: url !== frame.current || frame.ready ? 1 : 0, zIndex: url === frame.current ? 2 : 1, transition: `opacity ${fade}ms ease-in-out` }}>
        <Widget images={[url]} intervalMs={duration} transitionMs={fade} fitMode={fitMode} kenBurns={kenBurns} />
      </div>)}
  </div>;
}
