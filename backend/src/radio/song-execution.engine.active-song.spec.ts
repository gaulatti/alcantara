import { SongExecutionEngine } from './song-execution.engine';

// gaulatti/alcantara#69: the engine names the playback a stop should target. A program with no state has none, and a
// program with an active song names that song's playback id.
describe('SongExecutionEngine.activeSongPlaybackId', () => {
  function engine(): SongExecutionEngine {
    return new SongExecutionEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
    );
  }

  it('is null for a program the engine holds no state for', () => {
    expect(engine().activeSongPlaybackId('radio-1')).toBeNull();
  });

  it('is null while the state holds no active song', () => {
    const e = engine();
    e['ensureState']('radio-1');
    expect(e.activeSongPlaybackId('radio-1')).toBeNull();
  });

  it('names the playback of the active song', () => {
    const e = engine();
    e['ensureState']('radio-1').activeSong = {
      playbackRequestId: 'pb-9',
    } as never;
    expect(e.activeSongPlaybackId('radio-1')).toBe('pb-9');
  });
});
