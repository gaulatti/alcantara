import { RadioController } from './radio.controller';

// gaulatti/palazzo#69: the stop route names the newest playback the engine knows; the service reads Palazzo's on-air
// track only when the engine has none.

function controller(activeSongPlaybackId: string | null) {
  const radioService = { stopSong: jest.fn().mockResolvedValue(undefined) };
  const engine = {
    activeSongPlaybackId: jest.fn().mockReturnValue(activeSongPlaybackId),
    handleStopSong: jest.fn(),
  };
  const instance = new RadioController(
    radioService as never,
    engine as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { instance, radioService, engine };
}

describe('RadioController song stop (gaulatti/palazzo#69)', () => {
  it("names the engine's active song when it has one", async () => {
    const { instance, radioService, engine } = controller('B');
    await expect(instance.stopSong('radio-1')).resolves.toEqual({ ok: true });
    expect(engine.activeSongPlaybackId).toHaveBeenCalledWith('radio-1');
    expect(radioService.stopSong).toHaveBeenCalledWith('radio-1', 'B');
    expect(engine.handleStopSong).toHaveBeenCalledWith('radio-1');
  });

  it('leaves the id to the service when the engine has none', async () => {
    const { instance, radioService } = controller(null);
    await instance.stopSong('radio-1');
    expect(radioService.stopSong).toHaveBeenCalledWith('radio-1', undefined);
  });
});
