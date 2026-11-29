/* eslint-disable @typescript-eslint/no-unsafe-assignment -- a module required in isolation is untyped */
describe('RoutesController design metadata under unresolved imports', () => {
  it('records Object for the routes service when its module is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('./routes.service', () => ({}));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { RoutesController } = require('./routes.controller');
      expect(
        Reflect.getMetadata('design:paramtypes', RoutesController),
      ).toEqual([Object]);
    });
  });
});
