import { BadRequestException } from '@nestjs/common';
import { ScenesService } from './scenes.service';
import {
  mcpActor,
  noRecorder,
} from '../operator-change/operator-change-recorder.testing';

interface FixtureScene {
  id: number;
  name: string;
  layoutId: number;
  chyronText: string;
  externalSourceId: string | null;
  metadata: string;
}

function fixture(metadata: unknown = {}) {
  let scene: FixtureScene = {
    id: 7,
    name: 'Opening',
    layoutId: 2,
    chyronText: '',
    externalSourceId: null,
    metadata:
      typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
  };
  const prisma = {
    scene: {
      findMany: jest.fn(() => Promise.resolve([scene])),
      findUnique: jest.fn<Promise<FixtureScene | null>, []>(() =>
        Promise.resolve(scene),
      ),
      create: jest.fn((input: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: 8,
          ...input.data,
        }),
      ),
      update: jest.fn((input: { data: Partial<FixtureScene> }) => {
        scene = { ...scene, ...input.data };
        return Promise.resolve(scene);
      }),
      delete: jest.fn(() => Promise.resolve(scene)),
    },
    layout: {
      findUnique: jest.fn().mockResolvedValue({ componentType: 'lower-third' }),
    },
    externalSource: {
      findFirst: jest.fn().mockResolvedValue({ id: 'source-1' }),
    },
  };
  const programs = {
    getProgramIdsByAssignedScene: jest
      .fn()
      .mockResolvedValue(['program-a', 'program-b']),
    getProgramIdsByActiveScene: jest.fn().mockResolvedValue(['program-a']),
    broadcastUpdate: jest.fn<
      void,
      [string, { type: string; songIds: number[]; [field: string]: unknown }]
    >(),
    clearActiveScene: jest.fn().mockResolvedValue(['program-a']),
    getState: jest.fn((programId: string) =>
      Promise.resolve({
        programId,
        activeSceneId: null,
      }),
    ),
  };
  const recorder = noRecorder();
  const service = new ScenesService(prisma as any, programs as any, recorder);
  return { service, prisma, programs, recorder, current: () => scene };
}

const bracketMetadata = (extra: Record<string, unknown> = {}) => ({
  'modoitaliano-giorgia-bracket': {
    startRound: 'quarterfinals',
    randomSongPoolIds: [1, 2, 3, 4],
    voters: [
      { id: 'a', name: 'Alice' },
      { id: 'b', name: 'Bob' },
      { id: 'c', name: 'Carol' },
    ],
    matches: [{ id: 9, songAId: 1, songBId: 2 }],
    ...extra,
  },
});

describe('ScenesService persisted scene and program events', () => {
  afterEach(() => jest.useRealTimers());

  it('lists and reads scenes with their layout, newest first', async () => {
    const f = fixture();
    expect(await f.service.findAll()).toEqual([f.current()]);
    expect(f.prisma.scene.findMany).toHaveBeenCalledWith({
      include: { layout: true },
      orderBy: { createdAt: 'desc' },
    });
    expect(await f.service.findOne(7)).toBe(f.current());
    expect(f.prisma.scene.findUnique).toHaveBeenCalledWith({
      where: { id: 7 },
      include: { layout: true },
    });
  });

  it('serializes scene metadata and retains explicit external-source identity', async () => {
    const f = fixture();
    const created = await f.service.create({
      name: 'New',
      layoutId: 2,
      chyronText: 'Live',
      metadata: { mode: 'live' },
      externalSourceId: 'source-1',
    });
    expect(created).toEqual({
      id: 8,
      name: 'New',
      layoutId: 2,
      chyronText: 'Live',
      metadata: '{"mode":"live"}',
      externalSourceId: 'source-1',
    });
    const empty = await f.service.create({ name: 'Blank', layoutId: 2 });
    expect(empty.metadata).toBeNull();
    expect(empty.externalSourceId).toBeNull();
  });

  it('updates assigned scenes and sends the persisted result to every affected program', async () => {
    const f = fixture();
    const result = await f.service.update(7, {
      name: 'Renamed',
      layoutId: 3,
      chyronText: 'News',
      metadata: {},
      externalSourceId: null,
    });
    expect(f.prisma.scene.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: {
        name: 'Renamed',
        layoutId: 3,
        chyronText: 'News',
        metadata: '{}',
        externalSourceId: null,
      },
      include: { layout: true },
    });
    for (const programId of ['program-a', 'program-b']) {
      expect(f.programs.broadcastUpdate).toHaveBeenCalledWith(programId, {
        type: 'scene_update',
        programId,
        scene: result,
      });
    }
    await f.service.update(7, {});
    expect(f.prisma.scene.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: {} }),
    );
  });

  it('rejects a disappeared scene or layout before writing', async () => {
    const f = fixture();
    f.prisma.scene.findUnique.mockResolvedValueOnce(null);
    await expect(f.service.update(7, {})).rejects.toThrow('Scene not found');
    f.prisma.layout.findUnique.mockResolvedValueOnce(null);
    await expect(
      f.service.create({ name: 'Missing', layoutId: 99 }),
    ).rejects.toThrow('Layout not found');
    expect(f.prisma.scene.update).not.toHaveBeenCalled();
    expect(f.prisma.scene.create).not.toHaveBeenCalled();
  });

  it('requires a nonrevoked external identity and rejects source URLs anywhere in video metadata', async () => {
    const f = fixture();
    f.prisma.layout.findUnique.mockResolvedValue({
      componentType: 'video-stream',
    });
    await expect(
      f.service.create({ name: 'No source', layoutId: 2 }),
    ).rejects.toThrow('require externalSourceId');
    for (const metadata of [
      { sourceUrl: 'https://invalid.example' },
      { nested: [null, { sourceUrl: '' }] },
    ]) {
      await expect(
        f.service.create({
          name: 'URL',
          layoutId: 2,
          metadata,
          externalSourceId: 'source-1',
        }),
      ).rejects.toThrow('not a URL');
    }
    f.prisma.externalSource.findFirst.mockResolvedValueOnce(null);
    await expect(
      f.service.create({
        name: 'Revoked',
        layoutId: 2,
        externalSourceId: 'revoked',
      }),
    ).rejects.toThrow('External source not found');
    await f.service.create({
      name: 'Safe',
      layoutId: 2,
      metadata: { nested: [null, 'label', { sourceId: 'source-1' }] },
      externalSourceId: 'source-1',
    });
    expect(f.prisma.externalSource.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'source-1', revokedAt: null },
      select: { id: true },
    });
    expect(f.prisma.scene.create).toHaveBeenCalledTimes(1);
  });

  it('preserves an existing external identity on partial updates', async () => {
    const f = fixture();
    f.current().externalSourceId = 'source-1';
    f.prisma.layout.findUnique.mockResolvedValue({
      componentType: 'video-stream',
    });
    await f.service.update(7, { name: 'Updated' });
    expect(f.prisma.externalSource.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'source-1', revokedAt: null } }),
    );
    expect(f.current().externalSourceId).toBe('source-1');
  });

  it('sends chyron changes only to active programs', async () => {
    const f = fixture();
    const scene = await f.service.updateChyron(7, 'Breaking news');
    expect(scene.chyronText).toBe('Breaking news');
    expect(f.programs.broadcastUpdate).toHaveBeenCalledTimes(1);
    expect(f.programs.broadcastUpdate).toHaveBeenCalledWith('program-a', {
      type: 'chyron_update',
      scene,
    });
  });

  it('clears active scenes before deletion and refreshes the assignments of every affected program', async () => {
    const f = fixture();
    expect((await f.service.remove(7)).id).toBe(7);
    expect(f.programs.clearActiveScene).toHaveBeenCalledWith(7);
    expect(f.prisma.scene.delete).toHaveBeenCalledWith({ where: { id: 7 } });
    expect(f.programs.broadcastUpdate).toHaveBeenCalledWith('program-a', {
      type: 'scene_cleared',
    });
    expect(f.programs.broadcastUpdate).toHaveBeenCalledWith('program-b', {
      type: 'program_scenes_changed',
      state: { programId: 'program-b', activeSceneId: null },
    });
  });

  it('runs a seeded draw without reusing assigned songs, persists one result, and announces its completion', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const f = fixture(
      bracketMetadata({
        drawDurationSeconds: 1,
        randomSongPoolIds: [1, 2, 3, 4, 4, '5', -1, null],
      }),
    );
    const started = await f.service.drawBracket(7, { seed: 42 });
    expect(started).toEqual({
      drawId: Date.now(),
      durationSeconds: 1,
      sceneId: 7,
    });
    const start = f.programs.broadcastUpdate.mock.calls[0][1];
    expect(new Set(start.songIds)).toEqual(new Set([3, 4, 5]));
    expect(start.type).toBe('modoitaliano_bracket_draw_start');
    await jest.advanceTimersByTimeAsync(1000);
    const saved = JSON.parse(f.current().metadata)[
      'modoitaliano-giorgia-bracket'
    ];
    expect(saved.matches[8]).toEqual({
      id: 9,
      songAId: 1,
      songBId: 2,
      winnerId: null,
    });
    expect(saved.matches[9].songAId).toBe(start.songIds[0]);
    expect(f.programs.broadcastUpdate).toHaveBeenCalledWith(
      'program-b',
      expect.objectContaining({
        type: 'modoitaliano_bracket_draw_end',
        drawId: started.drawId,
        sceneId: 7,
      }),
    );
  });

  it('cancels an unfinished draw when the scene is edited', async () => {
    jest.useFakeTimers();
    const f = fixture(bracketMetadata({ drawDurationSeconds: 2 }));
    await f.service.drawBracket(7, { seed: 1 });
    await f.service.update(7, { name: 'Edited during draw' });
    await jest.advanceTimersByTimeAsync(3000);
    expect(f.prisma.scene.update).toHaveBeenCalledTimes(1);
    expect(
      f.programs.broadcastUpdate.mock.calls.map((call) => call[1].type),
    ).not.toContain('modoitaliano_bracket_draw_end');
  });

  it('replaces a previous draw timer and uses the configured fallback duration', async () => {
    jest.useFakeTimers();
    const f = fixture(bracketMetadata({ drawDurationSeconds: 0, drawSeed: 2 }));
    expect(
      (await f.service.drawBracket(7, { seed: NaN })).durationSeconds,
    ).toBe(2);
    expect((await f.service.drawBracket(7, { seed: 4 })).durationSeconds).toBe(
      2,
    );
    await jest.advanceTimersByTimeAsync(2000);
    expect(f.prisma.scene.update).toHaveBeenCalledTimes(1);
  });

  // A scene whose state names no bracket has none, and no brand's bracket key is assumed for it.
  it.each([null, 'invalid-json', '[]', 'null', '{}'])(
    'refuses a draw on a scene with no bracket: %p',
    async (metadata) => {
      const f = fixture();
      f.current().metadata = metadata as string;
      await expect(f.service.drawBracket(7, {})).rejects.toThrow(
        'This scene has no bracket',
      );
      expect(f.prisma.scene.update).not.toHaveBeenCalled();
    },
  );

  it.each([{}, { startRound: 'final' }])(
    'rejects a bracket without a quarterfinal contract: %p',
    async (bracket) => {
      const f = fixture();
      f.current().metadata = JSON.stringify({
        'harbor-light-bracket': bracket,
      });
      await expect(f.service.drawBracket(7, {})).rejects.toThrow(
        'only available for quarterfinal',
      );
      expect(f.prisma.scene.update).not.toHaveBeenCalled();
    },
  );

  it('rejects draws with an empty pool, a full bracket, or a missing scene', async () => {
    const f = fixture(bracketMetadata({ randomSongPoolIds: null }));
    await expect(f.service.drawBracket(7, {})).rejects.toThrow(
      'No available songs',
    );
    f.current().metadata = JSON.stringify(
      bracketMetadata({
        matches: [9, 10, 11, 12].map((id) => ({ id, songAId: 1, songBId: 2 })),
      }),
    );
    await expect(f.service.drawBracket(7, {})).rejects.toThrow(
      'No available songs',
    );
    f.prisma.scene.findUnique.mockResolvedValueOnce(null);
    await expect(f.service.drawBracket(7, {})).rejects.toThrow(
      'Scene not found',
    );
  });

  it('ignores a draw whose scene was removed before the timer completes', async () => {
    jest.useFakeTimers();
    const f = fixture(bracketMetadata({ drawDurationSeconds: 1 }));
    await f.service.drawBracket(7, { seed: 1 });
    f.prisma.scene.findUnique.mockResolvedValueOnce(null);
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.prisma.scene.update).not.toHaveBeenCalled();
  });

  it('opens a valid match and clears a prior voting result', async () => {
    const f = fixture(
      bracketMetadata({ votingWinnerId: 1, votingResultStartedAt: 123 }),
    );
    await f.service.openBracketVoting(7, {
      componentType: 'modoitaliano-giorgia-bracket',
      matchId: 9,
    });
    expect(
      JSON.parse(f.current().metadata)['modoitaliano-giorgia-bracket'],
    ).toEqual(
      expect.objectContaining({
        activeVotingMatchId: 9,
        votingWinnerId: null,
        votingResultStartedAt: null,
      }),
    );
  });

  it.each([0, 16, 1.5, NaN])(
    'rejects an invalid voting match id: %p',
    async (matchId) => {
      const f = fixture(bracketMetadata());
      await expect(
        f.service.openBracketVoting(7, { matchId }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        f.service.voteBracket(7, {
          matchId,
          voterId: 'a',
          songId: 1,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(f.prisma.scene.update).not.toHaveBeenCalled();
    },
  );

  it('requires complete unresolved pairings before opening voting', async () => {
    const f = fixture(bracketMetadata());
    await expect(
      f.service.openBracketVoting(7, { matchId: 1 }),
    ).rejects.toThrow('not open for voting');
    f.current().metadata = JSON.stringify(
      bracketMetadata({
        matches: [{ id: 9, songAId: 1, songBId: 2, winnerId: 1 }],
      }),
    );
    await expect(
      f.service.openBracketVoting(7, { matchId: 9 }),
    ).rejects.toThrow('not open for voting');
    f.prisma.scene.findUnique.mockResolvedValueOnce(null);
    await expect(
      f.service.openBracketVoting(7, { matchId: 9 }),
    ).rejects.toThrow('Scene not found');
  });

  it('persists individual votes, requires a majority and advances the winning song to its actual next match', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const f = fixture(bracketMetadata());
    await f.service.voteBracket(7, {
      matchId: 9,
      voterId: ' a ',
      songId: 1,
    });
    let saved = JSON.parse(f.current().metadata)[
      'modoitaliano-giorgia-bracket'
    ];
    expect(saved.matchVotes['9']).toEqual({ a: 1 });
    expect(saved.votingWinnerId).toBeNull();
    await f.service.voteBracket(7, {
      componentType: 'modoitaliano-giorgia-bracket',
      matchId: 9,
      voterId: 'b',
      songId: 1,
    });
    saved = JSON.parse(f.current().metadata)['modoitaliano-giorgia-bracket'];
    expect(saved.matches[8].winnerId).toBe(1);
    expect(saved.matches[12].songAId).toBe(1);
    expect(saved.votingWinnerId).toBe(1);
    expect(saved.votingResultStartedAt).toBe(Date.now());
  });

  it('allows withdrawing a vote without awarding a winner', async () => {
    const f = fixture(bracketMetadata({ matchVotes: { '9': { a: 1, b: 2 } } }));
    await f.service.voteBracket(7, {
      matchId: 9,
      voterId: 'a',
      songId: null,
    });
    const saved = JSON.parse(f.current().metadata)[
      'modoitaliano-giorgia-bracket'
    ];
    expect(saved.matchVotes['9']).toEqual({ a: null, b: 2 });
    expect(saved.votingWinnerId).toBeNull();
  });

  it('records a final winner without inventing a later match', async () => {
    const f = fixture(
      bracketMetadata({
        voters: [{ id: 'a', name: 'Alice' }],
        matches: [
          null,
          { id: 99 },
          { id: 0 },
          { id: 1.5 },
          { id: 15, songAId: 1, songBId: 2, winnerId: 'invalid' },
        ],
      }),
    );
    await f.service.voteBracket(7, {
      matchId: 15,
      voterId: 'a',
      songId: 2,
    });
    const saved = JSON.parse(f.current().metadata)[
      'modoitaliano-giorgia-bracket'
    ];
    expect(saved.matches).toHaveLength(15);
    expect(saved.matches[14].winnerId).toBe(2);
  });

  it('rejects invalid, unknown or missing voters and songs outside the pairing', async () => {
    const f = fixture(
      bracketMetadata({
        voters: [
          null,
          {},
          { id: 1, name: 'No id' },
          { id: 'a', name: 'Alice' },
        ],
      }),
    );
    await expect(
      f.service.voteBracket(7, {
        matchId: 9,
        voterId: ' ',
        songId: 1,
      }),
    ).rejects.toThrow('Invalid vote');
    await expect(
      f.service.voteBracket(7, {
        matchId: 9,
        voterId: 'missing',
        songId: 1,
      }),
    ).rejects.toThrow('Unknown voter');
    await expect(
      f.service.voteBracket(7, {
        matchId: 9,
        voterId: 'a',
        songId: 99,
      }),
    ).rejects.toThrow('Vote must be for a song');
    f.prisma.scene.findUnique.mockResolvedValueOnce(null);
    await expect(
      f.service.voteBracket(7, {
        matchId: 9,
        voterId: 'a',
        songId: 1,
      }),
    ).rejects.toThrow('Scene not found');
    expect(f.prisma.scene.update).not.toHaveBeenCalled();
  });
});

describe('ScenesService operator change record (gaulatti/alcantara#236)', () => {
  it('records who changed a scene with before and after of the name, never the chyron text or metadata', async () => {
    const f = fixture({ url: 'https://x.test?key=1' });
    f.recorder.actor.mockReturnValue(mcpActor);
    await f.service.update(7, { name: 'Updated', chyronText: 'Breaking news' });
    expect(f.recorder.record).toHaveBeenCalledTimes(1);
    expect(f.recorder.record).toHaveBeenCalledWith({
      actor: mcpActor,
      target: 'scene',
      targetId: '7',
      programId: null,
      capability: { mcp: 'scene_update', console: 'scene.update' },
      summary: {
        changed: ['chyronText', 'name'],
        before: { name: 'Opening' },
        after: { name: 'Updated' },
      },
    });
    expect(JSON.stringify(f.recorder.record.mock.calls)).not.toContain(
      'Breaking news',
    );
  });

  it('hands an automatic change to the recorder with no actor, which stores nothing', async () => {
    const f = fixture();
    await f.service.update(7, { name: 'Updated' });
    expect(f.recorder.record.mock.calls[0][0].actor).toBeNull();
  });

  it('records nothing for a change that was refused', async () => {
    const f = fixture();
    f.recorder.actor.mockReturnValue(mcpActor);
    f.prisma.scene.findUnique.mockResolvedValueOnce(null as never);
    await expect(f.service.update(7, { name: 'x' })).rejects.toThrow(
      'Scene not found',
    );
    expect(f.recorder.record).not.toHaveBeenCalled();
  });
});
