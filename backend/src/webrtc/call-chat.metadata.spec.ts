/* eslint-disable @typescript-eslint/no-require-imports */
// The decorator metadata TypeScript emits falls back to Object when a type has no runtime class at decoration time.
describe('call chat decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('records Object for the service collaborators when they are missing', () => {
    jest.isolateModules(() => {
      jest.doMock('../prisma.service', () => ({}));
      jest.doMock('./webrtc.service', () => ({}));
      jest.doMock('../observability/managed-metrics.service', () => ({}));
      const { CallChatService } = require('./call-chat.service') as Record<
        string,
        object
      >;
      expect(Reflect.getMetadata('design:paramtypes', CallChatService)).toEqual(
        [Object, Object, Object],
      );
    });
  });

  it('records Object for the controller service when it is missing', () => {
    jest.isolateModules(() => {
      jest.doMock('./call-chat.service', () => ({}));
      const { CallChatController } = require('./call-chat.controller') as {
        CallChatController: object;
      };
      expect(
        Reflect.getMetadata('design:paramtypes', CallChatController),
      ).toEqual([Object]);
    });
  });

  it('records a runtime Record binding for the request bodies when one exists', () => {
    // `Record<string, unknown>` has no runtime value, so TypeScript emits
    // `typeof Record === "function" ? Record : Object`.
    const globals = globalThis as { Record?: unknown };
    const hadRecord = 'Record' in globals;
    const original = globals.Record;
    class FakeRecord {}
    globals.Record = FakeRecord;
    try {
      jest.isolateModules(() => {
        const { CallChatController } = require('./call-chat.controller') as {
          CallChatController: { prototype: object };
        };
        for (const handler of ['send', 'listForGuest', 'sendFromGuest'])
          expect(
            Reflect.getMetadata(
              'design:paramtypes',
              CallChatController.prototype,
              handler,
            ),
          ).toEqual([FakeRecord]);
      });
    } finally {
      if (hadRecord) globals.Record = original;
      else delete globals.Record;
    }
  });
});
