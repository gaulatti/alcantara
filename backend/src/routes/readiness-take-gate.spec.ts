import {
  externalReadiness,
  guestReadiness,
  ReadinessTakeGate,
} from './readiness-take-gate';

const connected = (patch: Record<string, unknown> = {}) => ({
  slotNumber: 2,
  connectionState: 'connected',
  screening: false,
  tracks: [{ muted: false, source: 'microphone' }],
  ...patch,
});

describe('guest readiness', () => {
  it('is ready when connected, admitted and publishing an unmuted track', () => {
    expect(guestReadiness(connected())).toEqual({ ready: true });
  });

  it.each([
    [undefined, 'guest is not in the room'],
    [connected({ connectionState: 'reconnecting' }), 'guest is not connected'],
    [connected({ screening: true }), 'guest is not admitted yet'],
    [
      connected({ tracks: [{ muted: true }] }),
      'guest publishes no unmuted track',
    ],
    [connected({ tracks: [] }), 'guest publishes no unmuted track'],
  ])('refuses with a named reason', (participant, reason) => {
    expect(guestReadiness(participant as never)).toEqual({
      ready: false,
      reason,
    });
  });
});

describe('a fresh read before refusing a transient guest state (#900)', () => {
  function gateWith(reads: Array<unknown[] | Error>) {
    const listParticipants = jest.fn();
    for (const read of reads) {
      if (read instanceof Error) listParticipants.mockRejectedValueOnce(read);
      else listParticipants.mockResolvedValueOnce({ participants: read });
    }
    const webrtc = { listParticipants };
    const prisma = {
      program: { findUnique: jest.fn(() => Promise.resolve({ teamId: null })) },
      externalSource: { findUnique: jest.fn() },
    };
    return {
      gate: new ReadinessTakeGate(webrtc as never, prisma as never),
      listParticipants,
    };
  }

  it('passes a guest who has just joined and is visible on the second read', async () => {
    const { gate, listParticipants } = gateWith([
      [],
      [connected({ slotNumber: 2 })],
    ]);
    expect(await gate.check('show-1', ['guest:2'])).toEqual([
      { sourceKey: 'guest:2', ready: true },
    ]);
    expect(listParticipants).toHaveBeenCalledTimes(2);
  });

  it('still refuses a guest who is missing on the second read too', async () => {
    const { gate, listParticipants } = gateWith([[], []]);
    expect(await gate.check('show-1', ['guest:2'])).toEqual([
      {
        sourceKey: 'guest:2',
        ready: false,
        reason: 'guest is not in the room',
      },
    ]);
    expect(listParticipants).toHaveBeenCalledTimes(2);
  });

  it('does not re-read a guest who is waiting to be admitted: that is real state', async () => {
    const { gate, listParticipants } = gateWith([
      [connected({ slotNumber: 2, screening: true })],
    ]);
    expect(await gate.check('show-1', ['guest:2'])).toEqual([
      {
        sourceKey: 'guest:2',
        ready: false,
        reason: 'guest is not admitted yet',
      },
    ]);
    expect(listParticipants).toHaveBeenCalledTimes(1);
  });

  it('does not re-read an unreadable room: it is refused as unreadable', async () => {
    const { gate, listParticipants } = gateWith([new Error('room down')]);
    expect(await gate.check('show-1', ['guest:2'])).toEqual([
      {
        sourceKey: 'guest:2',
        ready: false,
        reason: 'guest state could not be read',
      },
    ]);
    expect(listParticipants).toHaveBeenCalledTimes(1);
  });
});

describe('scene TAKE asks for video too', () => {
  it('refuses a guest with an unmuted microphone and no video', () => {
    expect(guestReadiness(connected(), true)).toEqual({
      ready: false,
      reason: 'guest publishes no unmuted video',
    });
  });
  it('is ready with an unmuted camera', () => {
    expect(
      guestReadiness(
        connected({ tracks: [{ muted: false, source: 'camera' }] }),
        true,
      ),
    ).toEqual({ ready: true });
  });
  it('still ignores video when not required', () => {
    expect(guestReadiness(connected(), false)).toEqual({ ready: true });
  });
});

describe('external readiness', () => {
  const linked = {
    revokedAt: null,
    lifecycle: 'connected',
    health: 'healthy',
    programs: [{}],
  };

  it('is ready when connected or degraded, linked, not revoked and not unavailable', () => {
    expect(externalReadiness(linked)).toEqual({ ready: true });
    expect(externalReadiness({ ...linked, lifecycle: 'degraded' })).toEqual({
      ready: true,
    });
  });

  it.each([
    [null, 'source is not linked to this program'],
    [{ ...linked, programs: [] }, 'source is not linked to this program'],
    [{ ...linked, revokedAt: new Date() }, 'source is revoked'],
    [{ ...linked, lifecycle: 'waiting' }, 'source is not connected'],
    [{ ...linked, health: 'unavailable' }, 'source is unavailable'],
  ])('refuses with a named reason', (source, reason) => {
    expect(externalReadiness(source as never)).toEqual({
      ready: false,
      reason,
    });
  });
});

describe('ReadinessTakeGate', () => {
  function build(participants: unknown, source: unknown = null) {
    const webrtc = {
      listParticipants: jest.fn(() =>
        participants instanceof Error
          ? Promise.reject(participants)
          : Promise.resolve({ participants }),
      ),
    };
    const prisma = {
      program: { findUnique: jest.fn(() => Promise.resolve({ teamId: null })) },
      externalSource: { findUnique: jest.fn(() => Promise.resolve(source)) },
    };
    return {
      gate: new ReadinessTakeGate(webrtc as never, prisma as never),
      webrtc,
      prisma,
    };
  }

  it('answers each source in order and reads guests once', async () => {
    const { gate, webrtc } = build([
      connected({ slotNumber: 1 }),
      connected({ slotNumber: 2, connectionState: 'offline' }),
    ]);
    const checks = await gate.check('show-1', ['guest:1', 'guest:2']);
    expect(checks).toEqual([
      { sourceKey: 'guest:1', ready: true },
      { sourceKey: 'guest:2', ready: false, reason: 'guest is not connected' },
    ]);
    // Guest 2 is not connected, a transient state, so it is read once more before it is refused.
    expect(webrtc.listParticipants).toHaveBeenCalledTimes(2);
  });

  it('fails closed when guest state cannot be read', async () => {
    const { gate } = build(new Error('room down'));
    expect(await gate.check('show-1', ['guest:1'])).toEqual([
      {
        sourceKey: 'guest:1',
        ready: false,
        reason: 'guest state could not be read',
      },
    ]);
  });

  it('reads an external source scoped to the program', async () => {
    const id = '3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b';
    const { gate, prisma } = build([], {
      revokedAt: null,
      lifecycle: 'connected',
      health: 'healthy',
      programs: [{}],
    });
    expect(await gate.check('show-1', [`external:${id}`])).toEqual([
      { sourceKey: `external:${id}`, ready: true },
    ]);
    expect(prisma.externalSource.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id },
        include: { programs: { where: { programId: 'show-1' } } },
      }),
    );
  });

  it('fails closed when an external source cannot be read', async () => {
    const { gate, prisma } = build([]);
    prisma.externalSource.findUnique.mockRejectedValueOnce(
      new Error('db down'),
    );
    expect(
      await gate.check('show-1', [
        'external:3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b',
      ]),
    ).toEqual([
      {
        sourceKey: 'external:3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b',
        ready: false,
        reason: 'source state could not be read',
      },
    ]);
  });
});

describe('external source read for a team program (#900)', () => {
  it("reads through the team's scoped client, never the unscoped one", async () => {
    const id = '3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b';
    const scopedRead = jest.fn(() => Promise.resolve(null));
    const unscopedRead = jest.fn();
    const prisma = {
      program: { findUnique: jest.fn(() => Promise.resolve({ teamId: 4 })) },
      externalSource: { findUnique: unscopedRead },
      $extends: jest.fn(() => ({
        externalSource: { findUnique: scopedRead },
      })),
    };
    const gate = new ReadinessTakeGate({} as never, prisma as never);
    await expect(
      gate.check('show-1', [`external:${id}`]),
    ).resolves.toMatchObject([
      { ready: false, reason: 'source is not linked to this program' },
    ]);
    expect(prisma.$extends).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'team-4' }),
    );
    expect(unscopedRead).not.toHaveBeenCalled();
  });
});

describe('readiness gate decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('records Object for collaborators missing at decoration time', () => {
    jest.isolateModules(() => {
      jest.doMock('../webrtc/webrtc.service', () => ({}));
      jest.doMock('../prisma.service', () => ({}));
      const { ReadinessTakeGate: Isolated } = jest.requireActual<
        typeof import('./readiness-take-gate')
      >('./readiness-take-gate');
      expect(Reflect.getMetadata('design:paramtypes', Isolated)).toEqual([
        Object,
        Object,
      ]);
    });
  });
});
