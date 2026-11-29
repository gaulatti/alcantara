import { ProgramService } from './program.service';

// gaulatti/palazzo#64: every instant play that goes through ProgramService (the instant buttons, the rundown flights and
// the MCP instant tool all call playInstant) hands RadioService the instant's id, so the content key reaches Palazzo.
describe('ProgramService instant play carries the instant id to radio', () => {
  const updatedAt = new Date('2026-11-28T10:00:00.000Z');
  const instant = {
    id: 7,
    name: 'Jingle',
    enabled: true,
    audioUrl: 'https://media.example/i.mp3',
    volume: 0.5,
    assetId: 'asset-9',
    updatedAt,
  };

  function setup() {
    const radioService = {
      playInstant: jest.fn().mockResolvedValue(undefined),
    };
    const engine = { handleSequenceUpdated: jest.fn() };
    const service = new ProgramService(
      {} as never,
      radioService as never,
      engine as never,
    );
    jest
      .spyOn(service as any, 'instantClient')
      .mockReturnValue({
        instant: { findUnique: jest.fn().mockResolvedValue(instant) },
      });
    jest.spyOn(service as any, 'isRadioCapable').mockResolvedValue(true);
    jest
      .spyOn(service as any, 'broadcastUpdate')
      .mockImplementation(() => undefined);
    return { service, radioService };
  }

  it('hands the instant row being played to radio, with its audio, volume and program', async () => {
    const { service, radioService } = setup();

    await expect(service.playInstant(7, 'radio-1')).resolves.toEqual({
      ok: true,
    });

    expect(radioService.playInstant).toHaveBeenCalledWith(
      'radio-1',
      'https://media.example/i.mp3',
      0.5,
      undefined,
      expect.objectContaining({ id: 7, assetId: 'asset-9', updatedAt }),
    );
  });

  it('forwards nothing when the program is not radio-capable', async () => {
    const { service, radioService } = setup();
    jest.spyOn(service as any, 'isRadioCapable').mockResolvedValue(false);

    await service.playInstant(7, 'radio-1');

    expect(radioService.playInstant).not.toHaveBeenCalled();
  });
});
