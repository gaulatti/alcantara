/* eslint-disable @typescript-eslint/no-require-imports -- metadata tests load modules with unresolved tokens */
// The emitted `design:paramtypes` and `design:returntype` metadata fall back to `Object` when a type is not a
// function at decoration time (an unresolved import, or no global Promise). These tests run that fallback.
describe('presenters decorator metadata', () => {
  afterEach(() => {
    jest.dontMock('../prisma.service');
    jest.dontMock('@nestjs/config');
    jest.dontMock('./live-source-auth-audit.service');
    jest.dontMock('./presenter-auth.service');
  });

  it('records Object for the PrismaService constructor type of the presenter and audit services', () => {
    jest.isolateModules(() => {
      jest.doMock('../prisma.service', () => ({}));
      const { PresenterService } = require('./presenter.service');
      const {
        LiveSourceAuthAuditService,
      } = require('./live-source-auth-audit.service');
      expect(
        Reflect.getMetadata('design:paramtypes', PresenterService),
      ).toEqual([Object]);
      expect(
        Reflect.getMetadata('design:paramtypes', LiveSourceAuthAuditService),
      ).toEqual([Object]);
    });
  });

  it('records Object for both constructor types of PresenterAuthService when unresolved', () => {
    jest.isolateModules(() => {
      jest.doMock('../prisma.service', () => ({}));
      jest.doMock('./live-source-auth-audit.service', () => ({}));
      const { PresenterAuthService } = require('./presenter-auth.service');
      expect(
        Reflect.getMetadata('design:paramtypes', PresenterAuthService),
      ).toEqual([Object, Object]);
    });
  });

  it('records Object for both constructor types of LiveSourceAuthController when unresolved', () => {
    jest.isolateModules(() => {
      jest.doMock('@nestjs/config', () => ({}));
      jest.doMock('./presenter-auth.service', () => ({}));
      const {
        LiveSourceAuthController,
      } = require('./live-source-auth.controller');
      expect(
        Reflect.getMetadata('design:paramtypes', LiveSourceAuthController),
      ).toEqual([Object, Object]);
    });
  });

  it('records Object as the authorize return type when Promise is unavailable', () => {
    const realPromise = globalThis.Promise;
    let returnType: unknown;
    jest.isolateModules(() => {
      const {
        LiveSourceAuthController,
      } = require('./live-source-auth.controller');
      returnType = Reflect.getMetadata(
        'design:returntype',
        LiveSourceAuthController.prototype,
        'authorize',
      );
    });
    expect(returnType).toBe(realPromise);

    jest.isolateModules(() => {
      jest.doMock('@nestjs/config', () => ({}));
      jest.doMock('./presenter-auth.service', () => ({}));
      require('@nestjs/common');
      require('../auth/public.decorator');
      (globalThis as { Promise?: unknown }).Promise = undefined;
      try {
        const {
          LiveSourceAuthController,
        } = require('./live-source-auth.controller');
        returnType = Reflect.getMetadata(
          'design:returntype',
          LiveSourceAuthController.prototype,
          'authorize',
        );
      } finally {
        globalThis.Promise = realPromise;
      }
    });
    expect(returnType).toBe(Object);
  });
});
