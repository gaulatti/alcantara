import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceKey } from '../../models/routes';
import { useGuestPan } from './useGuestPan';

// gaulatti/alcantara#902: a source's pan is the server's; a refused or failed save leaves it as it was.

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ authFetch }));

const one = 'guest:1' as SourceKey;
const stored = () => Response.json({ programId: 'main show', pans: [{ sourceKey: one, pan: -0.5, updatedAt: '' }] });
const mount = () => renderHook(({ programId }) => useGuestPan(programId), { initialProps: { programId: 'main show' } });

beforeEach(() => authFetch.mockReset());
afterEach(cleanup);

describe('useGuestPan', () => {
  it('reads the stored pans and keeps what the server answers to a save', async () => {
    authFetch.mockResolvedValueOnce(stored());
    const { result } = mount();
    await waitFor(() => expect(result.current.pans.get(one)).toBe(-0.5));
    expect(authFetch).toHaveBeenCalledWith('/program/main%20show/pan');

    authFetch.mockResolvedValueOnce(Response.json({ pan: 0.25 }));
    await act(() => result.current.setPan(one, 0.3));
    expect(authFetch).toHaveBeenLastCalledWith('/program/main%20show/pan/guest%3A1', expect.objectContaining({ method: 'PUT', body: '{"pan":0.3}' }));
    expect(result.current.pans.get(one)).toBe(0.25);
    expect(result.current.error).toBeNull();
  });

  it('refuses a pan outside the range without asking the server', async () => {
    authFetch.mockResolvedValueOnce(stored());
    const { result } = mount();
    await waitFor(() => expect(result.current.pans.size).toBe(1));
    await act(() => result.current.setPan(one, 2));
    expect(result.current.error).toBe('Pan must be from -1 (left) to 1 (right).');
    expect(authFetch).toHaveBeenCalledTimes(1);
  });

  it('says a save failed and keeps the stored pan', async () => {
    authFetch.mockResolvedValueOnce(stored());
    const { result } = mount();
    await waitFor(() => expect(result.current.pans.size).toBe(1));
    authFetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await act(() => result.current.setPan(one, 1));
    expect(result.current.error).toBe('Pan was not saved.');
    authFetch.mockRejectedValueOnce('offline');
    await act(() => result.current.setPan(one, 1));
    expect(result.current.error).toBe('Pan was not saved.');
    expect(result.current.pans.get(one)).toBe(-0.5);
  });

  it.each([
    ['an error answer', () => Promise.resolve(new Response(null, { status: 500 }))],
    ['a failure with no message', () => Promise.reject('offline')],
  ])('says the pans could not be read after %s', async (_name, answer) => {
    authFetch.mockImplementationOnce(answer);
    const { result } = mount();
    await waitFor(() => expect(result.current.error).toBe('Guest pan could not be read.'));
  });

  it("drops a read, answered or failed, that arrives after the show changed", async () => {
    let answer!: (response: Response) => void;
    let fail!: (reason: Error) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    authFetch.mockReturnValueOnce(new Promise<Response>((_, reject) => (fail = reject)));
    authFetch.mockResolvedValueOnce(Response.json({ programId: 'c', pans: [] }));
    const view = mount();
    view.rerender({ programId: 'b' });
    view.rerender({ programId: 'c' });
    await act(async () => {
      answer(stored());
      fail(new Error('late'));
    });
    expect(view.result.current.pans.size).toBe(0);
    expect(view.result.current.error).toBeNull();
  });
});
