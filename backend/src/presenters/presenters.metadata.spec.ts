/* eslint-disable @typescript-eslint/no-require-imports -- metadata tests reflect unresolved tokens */
import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { PrismaService } from '../prisma.service';
import { LiveSourceAuthAuditService } from './live-source-auth-audit.service';
import { LiveSourceAuthController } from './live-source-auth.controller';
import { PresenterAuthService } from './presenter-auth.service';
import { PresenterService } from './presenter.service';
import { PresentersModule } from './presenters.module';

// Exercise the `design:paramtypes` and `design:returntype` fallbacks to `Object` that TypeScript
// emits when a dependency is unresolved at decoration time.
function paramTypes(
  file: string,
  exportName: string,
  unresolved: Record<string, object>,
): unknown {
  let result: unknown;
  jest.isolateModules(() => {
    for (const [path, replacement] of Object.entries(unresolved)) {
      jest.doMock(path, () => replacement);
    }
    const target = require(file)[exportName];
    result = Reflect.getMetadata('design:paramtypes', target);
  });
  jest.resetModules();
  return result;
}

describe('presenter decorator metadata', () => {
  afterEach(() => {
    jest.dontMock('../prisma.service');
    jest.dontMock('@nestjs/config');
    jest.dontMock('./live-source-auth-audit.service');
    jest.dontMock('./presenter-auth.service');
  });

  it('wires the decision controller, persistence, authentication and audit services', () => {
    expect(
      Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, PresentersModule),
    ).toEqual([LiveSourceAuthController]);
    expect(
      Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PresentersModule),
    ).toEqual([
      PrismaService,
      PresenterService,
      PresenterAuthService,
      LiveSourceAuthAuditService,
    ]);
    expect(
      Reflect.getMetadata(MODULE_METADATA.EXPORTS, PresentersModule),
    ).toEqual([PresenterService, PresenterAuthService]);
  });

  it('records Object for each constructor dependency that is unresolved', () => {
    const prisma = { '../prisma.service': {} };
    expect(
      paramTypes('./presenter.service', 'PresenterService', prisma),
    ).toEqual([Object]);
    expect(
      paramTypes(
        './live-source-auth-audit.service',
        'LiveSourceAuthAuditService',
        prisma,
      ),
    ).toEqual([Object]);
    expect(
      paramTypes('./presenter-auth.service', 'PresenterAuthService', {
        ...prisma,
        './live-source-auth-audit.service': {},
      }),
    ).toEqual([Object, Object]);
    expect(
      paramTypes('./live-source-auth.controller', 'LiveSourceAuthController', {
        '@nestjs/config': {},
        './presenter-auth.service': {},
      }),
    ).toEqual([Object, Object]);
  });

  it('records Object as the handler return type when Promise is unavailable', () => {
    const realPromise = globalThis.Promise;
    let returnType: unknown;
    jest.isolateModules(() => {
      require('@nestjs/common');
      require('@nestjs/config');
      require('node:crypto');
      require('../auth/public.decorator');
      require('./presenter-auth.service');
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
