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
    [
      './source-pan.controller',
      'SourcePanController',
      './source-pan.service',
      0,
    ],
    ['./source-pan.service', 'SourcePanService', '../prisma.service', 0],
    [
      './source-pan.service',
      'SourcePanService',
      '../program/program.service',
      1,
    ],
    [
      '../mcp/capabilities/source-pan',
      'SourcePanMcpTools',
      './source-pan.service',
      0,
    ],
  ])(
    '%s records Object for %s collaborator %s',
    (path, name, dependency, index) => {
      mocked = dependency;
      jest.isolateModules(() => {
        jest.doMock(mocked, () => ({}));
        const loaded = require(path) as Record<string, object>;
        // The service takes two collaborators; only the mocked one falls back.
        expect(
          (Reflect.getMetadata('design:paramtypes', loaded[name]) as unknown[])[
            index
          ],
        ).toBe(Object);
      });
    },
  );
});
