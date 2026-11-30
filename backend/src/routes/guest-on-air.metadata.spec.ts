/* eslint-disable @typescript-eslint/no-require-imports */
// The decorator metadata TypeScript emits falls back to Object when a collaborator class is missing at decoration time.
describe('guest on air decorator metadata', () => {
  let mocked = '';
  // A doMock outlives resetModules, and a later row loads that module for real.
  afterEach(() => {
    jest.dontMock(mocked);
    jest.resetModules();
  });

  it.each([
    [
      './guest-on-air.controller',
      'GuestOnAirController',
      './guest-on-air.service',
      0,
    ],
    ['./guest-on-air.service', 'GuestOnAirService', '../prisma.service', 0],
    [
      './guest-on-air.service',
      'GuestOnAirService',
      '../program/program.service',
      1,
    ],
    ['./guest-on-air.service', 'GuestOnAirService', './routes.service', 2],
    [
      './guest-on-air.service',
      'GuestOnAirService',
      '../observability/managed-metrics.service',
      3,
    ],
    [
      '../mcp/capabilities/guest-on-air',
      'GuestOnAirMcpTools',
      './guest-on-air.service',
      0,
    ],
    [
      '../mcp/capabilities/program-output',
      'ProgramOutputMcpTools',
      '../prisma.service',
      0,
    ],
    [
      '../mcp/capabilities/program-output',
      'ProgramOutputMcpTools',
      '../webrtc/webrtc.service',
      1,
    ],
  ])(
    '%s records Object for %s collaborator %s',
    (path, name, dependency, index) => {
      mocked = dependency;
      jest.isolateModules(() => {
        jest.doMock(mocked, () => ({}));
        const loaded = require(path) as Record<string, object>;
        const types = Reflect.getMetadata(
          'design:paramtypes',
          loaded[name],
        ) as unknown[];
        expect(types[index]).toBe(Object);
      });
    },
  );
});
