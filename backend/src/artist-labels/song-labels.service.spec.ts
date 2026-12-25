import { SongLabelsController } from './song-labels.controller';
import { SongLabelsService } from './song-labels.service';

function setup() {
  const prisma = {
    song: { findFirst: jest.fn().mockResolvedValue({ id: 7 }) },
    mediaLabel: { count: jest.fn().mockResolvedValue(2) },
    songLabel: {
      findMany: jest.fn(),
      deleteMany: jest.fn(() => 'delete'),
      createMany: jest.fn(() => 'create'),
    },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  return { prisma, service: new SongLabelsService(prisma as never) };
}

describe('SongLabelsService', () => {
  it('replaces the labels of a song in the order given', async () => {
    const { prisma, service } = setup();
    await expect(service.set(1, 7, ['b', 'a'])).resolves.toEqual({
      songId: 7,
      labelIds: ['b', 'a'],
    });
    expect(prisma.songLabel.createMany).toHaveBeenCalledWith({
      data: [
        { songId: 7, labelId: 'b', position: 0 },
        { songId: 7, labelId: 'a', position: 1 },
      ],
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(['delete', 'create']);
    expect(prisma.song.findFirst).toHaveBeenCalledWith({
      where: { id: 7, OR: [{ teamId: 1 }, { teamId: null }] },
      select: { id: true },
    });
  });

  it.each([
    [0, []],
    ['7', []],
    [7, 'a'],
    [7, ['a', 'a']],
    [7, ['']],
    [7, Array.from({ length: 11 }, (_, index) => `l${index}`)],
  ])('refuses song %p with labels %p', async (songId, labelIds) => {
    const { prisma, service } = setup();
    await expect(service.set(1, songId, labelIds)).rejects.toMatchObject({
      status: 400,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a song or a label the team cannot see', async () => {
    const { prisma, service } = setup();
    await expect(service.set(1, 7, ['a'])).rejects.toMatchObject({
      status: 400,
    });
    prisma.song.findFirst.mockResolvedValue(null);
    await expect(service.set(1, 7, ['a', 'b'])).rejects.toMatchObject({
      status: 404,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('lists the labels of each song in order, and those of one song', async () => {
    const { prisma, service } = setup();
    prisma.songLabel.findMany.mockResolvedValue([
      { songId: 7, labelId: 'b' },
      { songId: 7, labelId: 'a' },
      { songId: 9, labelId: 'c' },
    ]);
    await expect(service.list(0)).resolves.toEqual([
      { songId: 7, labelIds: ['b', 'a'] },
      { songId: 9, labelIds: ['c'] },
    ]);
    prisma.songLabel.findMany.mockResolvedValue([{ labelId: 'b' }]);
    await expect(service.songLabelsFor(7)).resolves.toEqual(['b']);
  });

  it('is served under the caller team', async () => {
    const labels = { list: jest.fn(), set: jest.fn() };
    const controller = new SongLabelsController(labels as never);
    const request = { user: { authorization: { teamId: 5 } } };
    controller.list(request);
    controller.set({ songId: 7, labelIds: ['a'] }, request);
    expect(labels.list).toHaveBeenCalledWith(5);
    expect(labels.set).toHaveBeenCalledWith(5, 7, ['a']);
  });
});
