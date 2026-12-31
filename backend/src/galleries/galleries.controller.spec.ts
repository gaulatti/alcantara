import { GalleriesController } from './galleries.controller';

describe('GalleriesController', () => {
  it('reads only up to four distinct gallery links from on-air and staged scenes', async () => {
    const programs = {
      getState: jest.fn().mockResolvedValue({
        activeScene: {
          metadata: JSON.stringify({
            slideshow: { galleryUrl: 'https://site/mediathek/One' },
            other: { galleryUrl: 'https://site/mediathek/Two' },
          }),
        },
        stagedScene: {
          metadata: JSON.stringify({
            slideshow: { galleryUrl: 'https://site/mediathek/One' },
            other: { galleryUrl: 'https://site/mediathek/Three' },
            third: { galleryUrl: 'https://site/mediathek/Four' },
            fourth: { galleryUrl: 'https://site/mediathek/Five' },
          }),
        },
      }),
    };
    const galleries = { getFeed: jest.fn(async (url: string) => ({ url })) };
    const controller = new GalleriesController(
      programs as never,
      galleries as never,
    );
    const result = await controller.getProgramGalleries('main');
    expect(programs.getState).toHaveBeenCalledWith('main');
    expect(galleries.getFeed).toHaveBeenCalledTimes(4);
    expect(galleries.getFeed).not.toHaveBeenCalledWith(
      'https://site/mediathek/Five',
    );
    expect(result.feeds).toHaveLength(4);
  });
});
