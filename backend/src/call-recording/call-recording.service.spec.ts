/* The tables and LiveKit are small untyped fakes. */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { EgressStatus, TrackSource } from 'livekit-server-sdk';

const egress = {
  listEgress: jest.fn(),
  startTrackEgress: jest.fn(),
  stopEgress: jest.fn(),
};
const rooms = { listParticipants: jest.fn() };
jest.mock('livekit-server-sdk', () => ({
  ...jest.requireActual<object>('livekit-server-sdk'),
  EgressClient: jest.fn(() => egress),
  RoomServiceClient: jest.fn(() => rooms),
}));

import {
  CallRecordingService,
  IDLE_STOP_MS,
  LOST_EGRESS_MS,
  MAX_ATTEMPTS,
  RECONCILE_MS,
  STALE_START_MS,
  isRecordedSource,
  objectKey,
} from './call-recording.service';
import { sourceParticipantIdentity } from '../external-sources/external-source.ingress';

type Row = Record<string, any>;

/** The two tables, with the two uniqueness rules the migration makes. */
function fakePrisma() {
  const recordings: Row[] = [];
  const tracks: Row[] = [];
  let ids = 0;
  const unique = () => Object.assign(new Error('unique'), { code: 'P2002' });
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === 'OR')
        return (value as Row[]).some((part) => matches(row, part));
      if (key === 'tracks')
        return tracks.some(
          (track) => track.recordingId === row.id && matches(track, value.some),
        );
      if (value && typeof value === 'object' && 'in' in value)
        return value.in.includes(row[key]);
      return row[key] === value;
    });
  const withTracks = (row: Row) => ({
    ...row,
    tracks: tracks
      .filter((t) => t.recordingId === row.id)
      .map((t) => ({ ...t })),
  });
  return {
    recordings,
    tracks,
    callRecording: {
      findFirst: jest.fn(async ({ where, include }: Row) => {
        const found = [...recordings].reverse().find((r) => matches(r, where));
        if (!found) return null;
        return include ? withTracks(found) : { ...found };
      }),
      findMany: jest.fn(async ({ where }: Row) =>
        recordings.filter((r) => matches(r, where)).map(withTracks),
      ),
      create: jest.fn(async ({ data }: Row) => {
        if (
          recordings.some((r) => r.programId === data.programId && !r.stoppedAt)
        )
          throw unique();
        const row = {
          id: `rec-${++ids}`,
          startedAt: new Date(),
          stoppedAt: null,
          stoppedBy: null,
          lastSourceAt: new Date(),
          ...data,
        };
        recordings.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) =>
        Object.assign(recordings.find((r) => r.id === where.id)!, data),
      ),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const found = recordings.filter((r) => matches(r, where));
        found.forEach((r) => Object.assign(r, data));
        return { count: found.length };
      }),
    },
    callRecordingTrack: {
      create: jest.fn(async ({ data }: Row) => {
        if (
          tracks.some(
            (t) =>
              t.recordingId === data.recordingId &&
              t.trackId === data.trackId &&
              t.attempt === data.attempt,
          )
        )
          throw unique();
        const row = {
          id: `file-${++ids}`,
          status: 'starting',
          egressId: null,
          createdAt: new Date(),
          ...data,
        };
        tracks.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: Row) =>
        Object.assign(tracks.find((t) => t.id === where.id)!, data),
      ),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const found = tracks.filter((t) => matches(t, where));
        found.forEach((t) => Object.assign(t, data));
        return { count: found.length };
      }),
      delete: jest.fn(async ({ where }: Row) => {
        tracks.splice(
          tracks.findIndex((t) => t.id === where.id),
          1,
        );
      }),
    },
  };
}

const guest = (...kinds: TrackSource[]) => ({
  identity: 'guest-1',
  tracks: kinds.map((source) => ({ sid: `TR_${source}`, source })),
});

describe('call recording', () => {
  let prisma: ReturnType<typeof fakePrisma>;
  let metrics: Record<string, jest.Mock>;
  let environment: Record<string, string | undefined>;
  let service: CallRecordingService;
  /** What LiveKit says it has: egress infos and the room's participants. */
  let infos: Row[];
  let participants: Row[];

  const build = (lease?: any) =>
    new CallRecordingService(
      { get: (key: string) => environment[key] } as any,
      prisma as any,
      metrics as any,
      lease,
    );
  const advance = (ms: number) => jest.advanceTimersByTime(ms);
  /** The egress joins the room, as a running one does. */
  const joinEgresses = () => {
    participants = [
      ...participants.filter((p) => !p.identity.startsWith('EG_')),
      ...infos.map((info) => ({ identity: info.egressId, tracks: [] })),
    ];
  };
  const statuses = () => prisma.tracks.map((t) => `${t.attempt}:${t.status}`);

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2027-01-02T03:04:05.678Z') });
    jest.clearAllMocks();
    prisma = fakePrisma();
    metrics = {
      recordCallRecordingCommand: jest.fn(),
      recordCallRecordingEgress: jest.fn(),
      setCallRecordingsActive: jest.fn(),
    };
    environment = {
      LIVEKIT_WS_URL: 'wss://livekit.example.invalid',
      LIVEKIT_API_KEY: 'key',
      LIVEKIT_API_SECRET: 'secret',
    };
    infos = [];
    participants = [guest(TrackSource.MICROPHONE)];
    let n = 0;
    egress.listEgress.mockImplementation(async () =>
      infos.map((info) => ({ ...info })),
    );
    egress.startTrackEgress.mockImplementation(async () => {
      const info = {
        egressId: `EG_${++n}`,
        status: EgressStatus.EGRESS_ACTIVE,
      };
      infos.push(info);
      return info;
    });
    egress.stopEgress.mockResolvedValue({});
    rooms.listParticipants.mockImplementation(async () => participants);
    service = build();
  });
  afterEach(() => jest.useRealTimers());

  it('records guests, the host mic and the desktop feed, and nothing else', () => {
    for (const identity of [
      'guest-abc',
      'operator-host-mic-main',
      'desktop-program-feed-main',
      sourceParticipantIdentity('0b5c'),
    ])
      expect(isRecordedSource('main', identity)).toBe(true);
    for (const identity of [
      'operator-0123',
      'operator-host-mic-other',
      'return-router-main',
      'renderer-main-1',
      'renderer-source-main-1',
      'contribution-main',
      'EG_1',
    ])
      expect(isRecordedSource('main', identity)).toBe(false);
  });

  it('names each file by program, start, participant, source, track and attempt', () => {
    expect(
      objectKey(
        { id: 'r1', programId: 'radio demo/x', startedAt: new Date() },
        { participantIdentity: 'guest-1', trackId: 'TR_a', source: 'camera' },
        2,
      ),
    ).toBe('calls/radio_demo_x/20270102T030405Z-r1/guest-1/camera-TR_a-2');
  });

  it('starts one egress for each source track, once', async () => {
    participants = [
      guest(
        TrackSource.CAMERA,
        TrackSource.MICROPHONE,
        TrackSource.SCREEN_SHARE,
        TrackSource.SCREEN_SHARE_AUDIO,
        TrackSource.UNKNOWN,
      ),
      { identity: 'operator-talkback', tracks: [{ sid: 'TR_t', source: 2 }] },
    ];
    const status = await service.start('main', 'operator');
    joinEgresses();
    await service.reconcile();

    expect(egress.startTrackEgress).toHaveBeenCalledTimes(5);
    expect(status.recording!.files.map((f) => f.source)).toEqual([
      'camera',
      'microphone',
      'screen',
      'screen-audio',
      'track',
    ]);
    const [room, output, track] = egress.startTrackEgress.mock.calls[0];
    expect(room).toBe('alcantara-main');
    expect(output.filepath).toBe(status.recording!.files[0].objectKey);
    expect(track).toBe(`TR_${TrackSource.CAMERA}`);
    expect(status.recording).toMatchObject({ active: true, stoppedAt: null });
    expect(metrics.recordCallRecordingCommand).toHaveBeenCalledWith(
      'start',
      'success',
    );
    expect(metrics.setCallRecordingsActive).toHaveBeenLastCalledWith(1);
  });

  it('picks up a source that joins later', async () => {
    participants = [];
    rooms.listParticipants.mockRejectedValueOnce(new Error('room not found'));
    await service.start('main', 'operator');
    expect(egress.startTrackEgress).not.toHaveBeenCalled();
    participants = [guest(TrackSource.CAMERA)];
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);
  });

  it('keeps the open recording when started again, even by two at once', async () => {
    await service.start('main', 'a');
    await service.start('main', 'b');
    expect(prisma.recordings).toHaveLength(1);
    expect(metrics.recordCallRecordingCommand).toHaveBeenLastCalledWith(
      'start',
      'unchanged',
    );
    prisma.callRecording.findFirst.mockResolvedValueOnce(null);
    await service.start('main', 'c');
    expect(prisma.recordings).toHaveLength(1);
  });

  it('passes on a database failure at start', async () => {
    prisma.callRecording.create.mockRejectedValueOnce(new Error('down'));
    await expect(service.start('main', 'a')).rejects.toThrow('down');
  });

  it('refuses to start without LiveKit or without Egress', async () => {
    egress.listEgress.mockRejectedValueOnce(new Error('no egress'));
    await expect(service.start('main', 'a')).rejects.toThrow(
      'Recording is unavailable.',
    );
    environment = {};
    await expect(service.start('main', 'a')).rejects.toThrow(
      'WebRTC is not configured.',
    );
    await service.reconcile();
    expect(prisma.recordings).toHaveLength(0);
    expect(prisma.callRecording.findMany).not.toHaveBeenCalled();
    expect(metrics.recordCallRecordingCommand.mock.calls).toEqual([
      ['start', 'unavailable'],
      ['start', 'unavailable'],
    ]);
  });

  it('uses the API URL when one is set', async () => {
    environment.LIVEKIT_API_URL = 'http://livekit:7880';
    environment.LIVEKIT_WS_URL = undefined;
    await service.start('main', 'a');
    expect(statuses()).toEqual(['1:recording']);
  });

  it.each([
    {},
    { LIVEKIT_API_URL: 'http://livekit:7880' },
    { LIVEKIT_API_URL: 'http://livekit:7880', LIVEKIT_API_KEY: 'key' },
  ])('does nothing with LiveKit half set up (%o)', async (half) => {
    environment = half;
    await service.reconcile();
    expect(prisma.callRecording.findMany).not.toHaveBeenCalled();
  });

  it('rejects a program id that is not one', async () => {
    await expect(service.status('a/b')).rejects.toThrow(
      'programId is invalid.',
    );
  });

  it('says so when a program has never recorded', async () => {
    await expect(service.status('main')).resolves.toEqual({
      programId: 'main',
      recording: null,
    });
  });

  it('stops every egress and reads how each ended', async () => {
    await service.start('main', 'a');
    joinEgresses();
    egress.stopEgress.mockRejectedValueOnce(new Error('already ending'));
    const stopping = await service.stop('main', 'b');
    expect(egress.stopEgress).toHaveBeenCalledWith('EG_1');
    expect(stopping.recording).toMatchObject({ active: false });
    expect(stopping.recording!.stoppedAt).not.toBeNull();

    // Uploading: it has left the room and is not taken for lost, however long it takes.
    participants = [];
    infos[0].status = EgressStatus.EGRESS_ENDING;
    await service.reconcile();
    advance(LOST_EGRESS_MS * 2);
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);

    infos[0].status = EgressStatus.EGRESS_COMPLETE;
    await service.reconcile();
    expect(statuses()).toEqual(['1:complete']);
    expect(egress.startTrackEgress).toHaveBeenCalledTimes(1);
    expect(metrics.recordCallRecordingEgress.mock.calls).toEqual([
      ['started'],
      ['completed'],
    ]);
    await service.reconcile();
    expect(metrics.setCallRecordingsActive).toHaveBeenLastCalledWith(0);
    await service.stop('main', 'b');
    expect(metrics.recordCallRecordingCommand).toHaveBeenLastCalledWith(
      'stop',
      'unchanged',
    );
  });

  it.each([
    EgressStatus.EGRESS_FAILED,
    EgressStatus.EGRESS_ABORTED,
    EgressStatus.EGRESS_LIMIT_REACHED,
  ])('records a new file after one ends as %s', async (ended) => {
    await service.start('main', 'a');
    infos[0].status = ended;
    await service.reconcile();
    expect(statuses()).toEqual(['1:failed', '2:recording']);
    expect(metrics.recordCallRecordingEgress).toHaveBeenCalledWith('failed');
  });

  it('replaces an egress that is called active but has left the room', async () => {
    await service.start('main', 'a');
    participants = [guest(TrackSource.MICROPHONE)];
    await service.reconcile();
    advance(LOST_EGRESS_MS - 1);
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);

    // Back in time: the count starts over.
    joinEgresses();
    await service.reconcile();
    participants = [guest(TrackSource.MICROPHONE)];
    await service.reconcile();
    advance(LOST_EGRESS_MS - 1);
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);

    advance(1);
    await service.reconcile();
    expect(egress.stopEgress).toHaveBeenCalledWith('EG_1');
    expect(statuses()).toEqual(['1:failed', '2:recording']);
  });

  it(`gives up on a track after ${MAX_ATTEMPTS} egresses`, async () => {
    await service.start('main', 'a');
    for (let attempt = 0; attempt < MAX_ATTEMPTS + 1; attempt += 1) {
      infos.forEach((info) => (info.status = EgressStatus.EGRESS_FAILED));
      await service.reconcile();
    }
    expect(prisma.tracks).toHaveLength(MAX_ATTEMPTS);
  });

  it('does not use up attempts while Egress refuses to start', async () => {
    egress.startTrackEgress.mockRejectedValue(new Error('no response'));
    await service.start('main', 'a');
    for (let turn = 0; turn < MAX_ATTEMPTS + 2; turn += 1)
      await service.reconcile();
    egress.startTrackEgress.mockRejectedValueOnce('not an error');
    await service.reconcile();
    expect(prisma.tracks).toHaveLength(0);
    expect(metrics.recordCallRecordingEgress).toHaveBeenCalledWith(
      'start_failed',
    );

    egress.startTrackEgress.mockResolvedValue({ egressId: 'EG_back' });
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);
  });

  it('fails a claim whose start was lost with its instance', async () => {
    await service.start('main', 'a');
    Object.assign(prisma.tracks[0], { status: 'starting', egressId: null });
    await service.reconcile();
    expect(statuses()).toEqual(['1:starting']);
    advance(STALE_START_MS + 1);
    await service.reconcile();
    expect(statuses()).toEqual(['1:failed', '2:recording']);
  });

  it('leaves a track another instance claimed, and counts an end once', async () => {
    participants = [guest(TrackSource.CAMERA)];
    prisma.callRecordingTrack.create.mockRejectedValueOnce(
      Object.assign(new Error('claimed'), { code: 'P2002' }),
    );
    await service.start('main', 'a');
    expect(egress.startTrackEgress).not.toHaveBeenCalled();

    await service.reconcile();
    infos[0].status = EgressStatus.EGRESS_COMPLETE;
    participants = [];
    prisma.callRecordingTrack.updateMany.mockResolvedValueOnce({ count: 0 });
    metrics.recordCallRecordingEgress.mockClear();
    await service.reconcile();
    expect(metrics.recordCallRecordingEgress).not.toHaveBeenCalled();
  });

  it('starts nothing once Stop was pressed during the pass', async () => {
    participants = [];
    await service.start('main', 'a');
    participants = [guest(TrackSource.CAMERA)];
    rooms.listParticipants.mockImplementationOnce(async () => {
      prisma.recordings[0].stoppedAt = new Date();
      return participants;
    });
    await service.reconcile();
    expect(egress.startTrackEgress).not.toHaveBeenCalled();
  });

  it('carries on past a program that fails and a database error', async () => {
    await service.start('main', 'a');
    prisma.tracks.length = 0;
    prisma.callRecordingTrack.create.mockRejectedValueOnce(new Error('down'));
    await service.reconcile();
    rooms.listParticipants.mockRejectedValueOnce(new Error('unreachable'));
    await service.reconcile();
    egress.listEgress.mockRejectedValueOnce('unreachable');
    await service.reconcile();
    await service.reconcile();
    expect(statuses()).toEqual(['1:recording']);
  });

  it('stops by itself after the room has had no source for long enough', async () => {
    participants = [];
    await service.start('main', 'a');
    advance(IDLE_STOP_MS);
    await service.reconcile();
    expect(prisma.recordings[0].stoppedAt).toBeNull();
    advance(1);
    await service.reconcile();
    expect(prisma.recordings[0].stoppedBy).toBe('idle');
    expect(metrics.recordCallRecordingCommand).toHaveBeenCalledWith(
      'idle_stop',
      'success',
    );
  });

  it('answers Start and Stop even when the first pass fails', async () => {
    prisma.callRecording.findMany.mockRejectedValue(new Error('down'));
    await expect(service.start('main', 'a')).resolves.toMatchObject({
      programId: 'main',
    });
    await expect(service.stop('main', 'a')).resolves.toMatchObject({
      programId: 'main',
    });
  });

  it('runs one pass at a time', async () => {
    let release!: () => void;
    prisma.callRecording.findMany.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          release = () => reject(new Error('down'));
        }),
    );
    const first = service.reconcile();
    const second = service.reconcile();
    expect(prisma.callRecording.findMany).toHaveBeenCalledTimes(1);
    release();
    await expect(first).rejects.toThrow('down');
    await second;
    expect(prisma.callRecording.findMany).toHaveBeenCalledTimes(2);
  });

  it('reconciles on a timer until the module is destroyed', async () => {
    const pass = jest
      .spyOn(service, 'reconcile')
      .mockRejectedValue(new Error('away'));
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(RECONCILE_MS * 2);
    expect(pass).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(RECONCILE_MS);
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('waits for the playout lease before reconciling', () => {
    const lease = { whenActive: jest.fn() };
    build(lease).onModuleInit();
    expect(lease.whenActive).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
