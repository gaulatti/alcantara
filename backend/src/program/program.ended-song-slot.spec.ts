import { ProgramService } from './program.service';

/** The song slot after a single song ends on its own: the on-air page shows a song as playing while it is there. */
function harness(songSequence: unknown) {
  const update = jest.fn().mockResolvedValue({});
  const broadcastUpdate = jest.fn();
  const service = {
    prisma: {
      programState: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            songSequence === undefined ? null : { songSequence, audioMixer: {} },
          ),
        update,
      },
    },
    broadcastUpdate,
    withResolvedProgramAudioMixerSettings: () => ({ mixer: true }),
  };
  const run = (endedAudioUrl: string) =>
    (
      ProgramService.prototype as unknown as {
        emptyEndedSongSlot(programId: string, url: string): Promise<void>;
      }
    ).emptyEndedSongSlot.call(service, 'tv', endedAudioUrl);
  return { run, update, broadcastUpdate };
}

const single = (overrides: Record<string, unknown> = {}) => ({
  mode: 'manual',
  loop: false,
  activeItemId: 'song_1',
  items: [{ id: 'song_1', kind: 'preset', audioUrl: 'https://a/one.mp3' }],
  ...overrides,
});

describe('the song slot when a single song ends on its own', () => {
  it('empties the slot and tells every page', async () => {
    const { run, update, broadcastUpdate } = harness(single());
    await run('https://a/one.mp3');
    expect(update).toHaveBeenCalledWith({
      where: { programId: 'tv' },
      data: { songSequence: expect.objectContaining({ activeItemId: null }) },
    });
    expect(broadcastUpdate).toHaveBeenCalledWith(
      'tv',
      expect.objectContaining({
        type: 'audio_bus_update',
        settings: expect.objectContaining({
          songSequence: expect.objectContaining({ activeItemId: null }),
          mixerSettings: { mixer: true },
        }),
      }),
    );
  });

  it.each([
    ['another song already holds the slot', single(), 'https://a/other.mp3'],
    ['the slot is already empty', single({ activeItemId: null }), 'https://a/one.mp3'],
    ['the sequence plays on its own', single({ mode: 'autoplay' }), 'https://a/one.mp3'],
    [
      'it is a rotation of several songs',
      single({
        items: [
          { id: 'song_1', kind: 'preset', audioUrl: 'https://a/one.mp3' },
          { id: 'song_2', kind: 'preset', audioUrl: 'https://a/two.mp3' },
        ],
      }),
      'https://a/one.mp3',
    ],
    ['the ended song is unknown', single(), ''],
    ['the show has no state', undefined, 'https://a/one.mp3'],
  ])('leaves the slot alone when %s', async (_name, sequence, ended) => {
    const { run, update, broadcastUpdate } = harness(sequence);
    await run(ended);
    expect(update).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });
});
