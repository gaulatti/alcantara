import { hashPresenterPassword } from './presenter-password';

jest.mock('node:crypto', () => {
  const actual =
    jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return {
    ...actual,
    scrypt: jest.fn(
      (
        _password: unknown,
        _salt: unknown,
        _length: unknown,
        _cost: unknown,
        callback: (error: Error | null, key?: Buffer) => void,
      ) => callback(new Error('scrypt failed')),
    ),
  };
});

describe('presenter password key derivation failure', () => {
  it('rejects when scrypt reports an error', async () => {
    await expect(
      hashPresenterPassword('a-long-enough-password'),
    ).rejects.toThrow('scrypt failed');
  });
});
