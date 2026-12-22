import { REQUIRED_PERMISSION_KEY } from '../auth/require-permission.decorator';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { MediaChainController } from './media-chain.controller';

/** The handler as an object, not a method reference (the lint rule for unbound methods). */
const handler = (name: 'getMediaChain' | 'putMediaChain') =>
  (MediaChainController.prototype as unknown as Record<string, object>)[name];

describe('MediaChainController (alcantara#946-2)', () => {
  const service = {
    get: jest.fn().mockResolvedValue({ leaseSeconds: 90 }),
    put: jest.fn().mockResolvedValue({ leaseSeconds: 120 }),
  };
  const controller = new MediaChainController(service as never);

  it('answers a read with the program id and its chain', async () => {
    await expect(controller.getMediaChain('modoitaliano.tv')).resolves.toEqual({
      programId: 'modoitaliano.tv',
      mediaChain: { leaseSeconds: 90 },
    });
    expect(service.get).toHaveBeenCalledWith('modoitaliano.tv');
  });

  it('answers a write with the stored chain', async () => {
    const body = { leaseSeconds: 120 };
    await expect(
      controller.putMediaChain('modoitaliano.tv', body),
    ).resolves.toEqual({
      programId: 'modoitaliano.tv',
      mediaChain: { leaseSeconds: 120 },
    });
    expect(service.put).toHaveBeenCalledWith('modoitaliano.tv', body);
  });

  it('requires program.read on the reads and program.manage on the write', () => {
    expect(
      Reflect.getMetadata(REQUIRED_PERMISSION_KEY, MediaChainController),
    ).toBe(ALCANTARA_PERMISSIONS.program.read);
    expect(
      Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler('getMediaChain')),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler('putMediaChain')),
    ).toBe(ALCANTARA_PERMISSIONS.program.manage);
  });
});
