import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulcastSettings } from './SimulcastSettings';

const services = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), recipes: vi.fn() }));
vi.mock('../services/simulcast', () => ({ fetchSimulcast: services.get, saveSimulcast: services.save }));
vi.mock('../services/recipes', () => ({ fetchRecipes: services.recipes }));

beforeEach(() => {
  services.get.mockReset().mockResolvedValue({ enabled: false, radioProgramId: null, recipeId: 9 });
  services.save.mockReset().mockImplementation((_: string, config: object) => Promise.resolve(config));
  services.recipes.mockReset().mockResolvedValue([{ id: 9, name: 'Radio song', slideshowSceneId: 91 }]);
});

afterEach(cleanup);

describe('SimulcastSettings', () => {
  it('turns the simulcast on with the radio and the recipe', async () => {
    render(<SimulcastSettings programId='station.tv' radios={['station.fm']} />);
    const box = screen.getByLabelText('Simulcast station.tv');
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    await screen.findByText('Commanded by station.fm');
    expect(services.save).toHaveBeenCalledWith('station.tv', { enabled: true, radioProgramId: 'station.fm', recipeId: 9 });
  });

  it('cannot be turned on without a recipe', async () => {
    services.get.mockResolvedValue({ enabled: false, radioProgramId: 'station.fm', recipeId: null });
    render(<SimulcastSettings programId='station.tv' radios={['station.fm']} />);
    await waitFor(() => expect(services.recipes).toHaveBeenCalled());
    expect(screen.getByLabelText('Simulcast station.tv')).toBeDisabled();
  });

  it('says why a change was refused', async () => {
    services.save.mockRejectedValue(new Error('The rundown "Estrenos" is running. Stop it before the simulcast.'));
    render(<SimulcastSettings programId='station.tv' radios={['station.fm']} />);
    const box = screen.getByLabelText('Simulcast station.tv');
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    expect(await screen.findByText(/Estrenos/)).toBeInTheDocument();
  });

  it('shows nothing when there is no radio to attach to', () => {
    const { container } = render(<SimulcastSettings programId='station.tv' radios={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
