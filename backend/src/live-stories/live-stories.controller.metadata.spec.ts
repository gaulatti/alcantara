/* eslint-disable @typescript-eslint/no-require-imports -- isolated module loads are loosely typed. */
describe('LiveStoriesController decorator metadata', () => {
  afterEach(() => {
    jest.dontMock('../program/program.service');
    jest.dontMock('./live-stories.service');
  });

  it('records Object for the constructor types when their tokens are unresolved', () => {
    jest.isolateModules(() => {
      jest.doMock('../program/program.service', () => ({}));
      jest.doMock('./live-stories.service', () => ({
        liveStoryUrlsOfScenes: () => [],
      }));
      const { LiveStoriesController } = require('./live-stories.controller');
      expect(
        Reflect.getMetadata('design:paramtypes', LiveStoriesController),
      ).toEqual([Object, Object]);
    });
  });

  it('records Object as the handler return type when Promise is unavailable', () => {
    const realPromise = globalThis.Promise;
    let returnType: unknown;
    jest.isolateModules(() => {
      jest.doMock('../program/program.service', () => ({
        ProgramService: class {},
      }));
      require('@nestjs/common');
      require('./live-stories.service');
      require('../auth/public.decorator');
      (globalThis as { Promise?: unknown }).Promise = undefined;
      try {
        const { LiveStoriesController } = require('./live-stories.controller');
        returnType = Reflect.getMetadata(
          'design:returntype',
          LiveStoriesController.prototype,
          'getProgramLiveStories',
        );
      } finally {
        globalThis.Promise = realPromise;
      }
    });
    expect(returnType).toBe(Object);
  });
});
