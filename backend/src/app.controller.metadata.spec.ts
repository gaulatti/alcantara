describe('AppController design metadata under unresolved circular imports', () => {
  it('records Object for the constructor dependency when AppService is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('./app.service', () => ({}));
      const { AppController } =
        jest.requireActual<typeof import('./app.controller')>(
          './app.controller',
        );
      expect(Reflect.getMetadata('design:paramtypes', AppController)).toEqual([
        Object,
      ]);
    });
  });
});
