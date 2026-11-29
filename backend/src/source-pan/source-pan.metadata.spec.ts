/* eslint-disable @typescript-eslint/no-require-imports */
// The decorator metadata TypeScript emits falls back to Object when a collaborator class is missing at decoration time.
describe('source pan decorator metadata', () => {
  let mocked = '';
  // A doMock outlives resetModules, and a later row loads that module for real.
  afterEach(() => {
    jest.dontMock(mocked);
    jest.resetModules();
  });

  it.each([
    ['./source-pan.controller', 'SourcePanController', './source-pan.service'],
    ['./source-pan.service', 'SourcePanService', '../prisma.service'],
    [
      '../mcp/capabilities/source-pan',
      'SourcePanMcpTools',
      './source-pan.service',
    ],
  ])('%s records Object for its collaborator', (path, name, dependency) => {
    mocked = dependency;
    jest.isolateModules(() => {
      jest.doMock(mocked, () => ({}));
      const loaded = require(path) as Record<string, object>;
      // The service takes two collaborators; only the mocked one falls back.
      expect(
        (
          Reflect.getMetadata('design:paramtypes', loaded[name]) as unknown[]
        )[0],
      ).toBe(Object);
    });
  });
});
