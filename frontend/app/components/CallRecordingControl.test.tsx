import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_RECORDING_REFRESH_MS, CallRecordingControl } from './CallRecordingControl';

const fetcher = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ authFetch: fetcher }));

const answer = (recording: unknown) => Response.json({ programId: 'main', recording });
const recording = (...statuses: string[]) => ({ active: true, files: statuses.map((status) => ({ participantIdentity: 'guest-1', source: 'camera', status })) });
const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await pass();
};
const mount = async (canOperate = true) => {
  const view = render(<CallRecordingControl programId='radio one' canOperate={canOperate} />);
  await pass();
  return view;
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fetcher.mockReset();
});

describe('CallRecordingControl', () => {
  it('shows nothing against a backend without the route, or one that cannot be reached', async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 })).mockRejectedValue(new Error('offline'));
    const view = await mount();
    await pass(CALL_RECORDING_REFRESH_MS);
    expect(view.container.textContent).toBe('');
    expect(fetcher).toHaveBeenCalledWith('/webrtc/rooms/radio%20one/recording');
  });

  it('starts, says how many sources are written, and stops', async () => {
    fetcher.mockResolvedValueOnce(answer(null));
    await mount();
    expect(screen.getByRole('status').textContent).toBe('Not recording.');

    fetcher.mockResolvedValueOnce(answer(recording()));
    await press('Record sources');
    expect(fetcher).toHaveBeenLastCalledWith('/webrtc/rooms/radio%20one/recording/start', { method: 'POST' });
    expect(screen.getByRole('status').textContent).toContain('Nothing is being written');

    fetcher.mockResolvedValueOnce(answer(recording('recording', 'failed')));
    await pass(CALL_RECORDING_REFRESH_MS);
    expect(screen.getByRole('status').textContent).toBe('Recording 1 source.');
    fetcher.mockResolvedValueOnce(answer(recording('recording', 'recording')));
    await pass(CALL_RECORDING_REFRESH_MS);
    expect(screen.getByRole('status').textContent).toBe('Recording 2 sources.');

    fetcher.mockResolvedValueOnce(answer({ active: false, files: [] }));
    await press('Stop recording');
    expect(fetcher).toHaveBeenLastCalledWith('/webrtc/rooms/radio%20one/recording/stop', { method: 'POST' });
    expect(screen.getByRole('status').textContent).toBe('Not recording.');
  });

  it('says why a command failed', async () => {
    fetcher.mockResolvedValueOnce(answer(null));
    await mount();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await press('Record sources');
    expect(screen.getByRole('alert').textContent).toBe('Recording did not start. The recording service is not answering.');
    fetcher.mockRejectedValueOnce(new Error('offline'));
    await press('Record sources');
    expect(screen.getByRole('alert').textContent).toBe('Recording did not start.');
    fetcher.mockResolvedValueOnce(answer(recording('recording')));
    await pass(CALL_RECORDING_REFRESH_MS);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await press('Stop recording');
    expect(screen.getByRole('alert').textContent).toBe('Recording did not stop.');
  });

  it('does not let a slow read undo what Start returned', async () => {
    fetcher.mockResolvedValueOnce(answer(null));
    await mount();
    let late!: (response: Response) => void;
    fetcher.mockReturnValueOnce(new Promise<Response>((resolve) => (late = resolve)));
    await pass(CALL_RECORDING_REFRESH_MS);
    fetcher.mockResolvedValueOnce(answer(recording('recording')));
    await press('Record sources');
    await act(async () => late(answer(null)));
    await pass();
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeTruthy();
  });

  it('only shows the state to someone who cannot operate calls', async () => {
    fetcher.mockResolvedValueOnce(answer(null));
    await mount(false);
    expect((screen.getByRole('button', { name: 'Record sources' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("never shows one show's recording under another", async () => {
    fetcher.mockResolvedValueOnce(answer(recording('recording')));
    const view = await mount();
    fetcher.mockReturnValue(new Promise(() => undefined));
    view.rerender(<CallRecordingControl programId='other' canOperate />);
    await pass();
    expect(view.container.textContent).toBe('');
  });
});
