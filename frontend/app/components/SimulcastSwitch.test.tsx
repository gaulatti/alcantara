import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SimulcastSwitch } from './SimulcastSwitch';

const fetchSimulcast = vi.fn();
const saveSimulcast = vi.fn();
vi.mock('../services/simulcast', () => ({
  fetchSimulcast: (...args: unknown[]) => fetchSimulcast(...args),
  saveSimulcast: (...args: unknown[]) => saveSimulcast(...args),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ON = { enabled: true, radioProgramId: 'radio.fm', recipeId: 9 };

it('turns the simulcast off and on with one click, keeping the radio and recipe', async () => {
  fetchSimulcast.mockResolvedValue(ON);
  saveSimulcast.mockResolvedValueOnce({ ...ON, enabled: false }).mockResolvedValueOnce(ON);
  render(<SimulcastSwitch programId='show.tv' />);
  const button = await screen.findByRole('button', { name: 'Simulcast on' });
  expect(button.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button);
  await screen.findByRole('button', { name: 'Simulcast off' });
  expect(saveSimulcast).toHaveBeenCalledWith('show.tv', { ...ON, enabled: false });
  fireEvent.click(screen.getByRole('button', { name: 'Simulcast off' }));
  await screen.findByRole('button', { name: 'Simulcast on' });
  expect(saveSimulcast).toHaveBeenLastCalledWith('show.tv', { ...ON, enabled: true });
});

it('shows nothing for a show with no radio or recipe chosen, or one that cannot be read', async () => {
  fetchSimulcast.mockResolvedValueOnce({ enabled: false, radioProgramId: null, recipeId: null });
  const first = render(<SimulcastSwitch programId='a.tv' />);
  await waitFor(() => expect(fetchSimulcast).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();
  first.unmount();
  fetchSimulcast.mockRejectedValueOnce(new Error('HTTP 404'));
  render(<SimulcastSwitch programId='b.tv' />);
  await waitFor(() => expect(fetchSimulcast).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps the state and says why when the change is refused', async () => {
  fetchSimulcast.mockResolvedValue(ON);
  saveSimulcast.mockRejectedValue(new Error('Not allowed'));
  render(<SimulcastSwitch programId='show.tv' />);
  fireEvent.click(await screen.findByRole('button', { name: 'Simulcast on' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Simulcast on' }).getAttribute('title')).toBe('Not allowed'));
});
