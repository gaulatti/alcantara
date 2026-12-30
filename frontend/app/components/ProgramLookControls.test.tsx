import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProgramLookControls } from './ProgramLookControls';

afterEach(cleanup);

const row = (name: string) => within(screen.getByRole('group', { name }));
const pressed = (name: string) =>
  row(name)
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-pressed') === 'true')
    .map((button) => button.textContent);

it('shows the three options under "Show look", each on, off or per scene', () => {
  render(<ProgramLookControls look={{ showWorldClocks: false, showLogo: true }} canOperate onChange={vi.fn()} />);
  expect(within(screen.getByRole('region', { name: 'Show look' })).getByRole('heading', { name: 'Show look' })).toBeInTheDocument();
  for (const name of ['World clocks', 'Logo', 'Song progress']) {
    expect(
      row(name)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['On', 'Off', 'Per scene']);
  }
  expect(pressed('World clocks')).toEqual(['Off']);
  expect(pressed('Logo')).toEqual(['On']);
  expect(pressed('Song progress')).toEqual(['Per scene']);
});

it('reads no look, a null look and a value that is not a boolean as per scene', () => {
  for (const look of [undefined, null, {}, { showLogo: null }, { showLogo: 'yes' }]) {
    render(<ProgramLookControls look={look as never} canOperate onChange={vi.fn()} />);
    for (const name of ['World clocks', 'Logo', 'Song progress']) expect(pressed(name)).toEqual(['Per scene']);
    cleanup();
  }
});

it('reports the whole look with the one option changed, and null for per scene', () => {
  const onChange = vi.fn();
  render(<ProgramLookControls look={{ showWorldClocks: false, showLogo: true }} canOperate onChange={onChange} />);
  fireEvent.click(row('Song progress').getByRole('button', { name: 'Off' }));
  expect(onChange).toHaveBeenLastCalledWith({ showWorldClocks: false, showLogo: true, showPlaybackProgress: false });
  fireEvent.click(row('World clocks').getByRole('button', { name: 'On' }));
  expect(onChange).toHaveBeenLastCalledWith({ showWorldClocks: true, showLogo: true, showPlaybackProgress: null });
  fireEvent.click(row('Logo').getByRole('button', { name: 'Per scene' }));
  expect(onChange).toHaveBeenLastCalledWith({ showWorldClocks: false, showLogo: null, showPlaybackProgress: null });
  expect(onChange).toHaveBeenCalledTimes(3);
});

it('reports nothing for the choice already selected', () => {
  const onChange = vi.fn();
  render(<ProgramLookControls look={{ showLogo: true }} canOperate onChange={onChange} />);
  fireEvent.click(row('Logo').getByRole('button', { name: 'On' }));
  fireEvent.click(row('World clocks').getByRole('button', { name: 'Per scene' }));
  expect(onChange).not.toHaveBeenCalled();
});

it('shows the look and changes nothing for someone who cannot operate', () => {
  const onChange = vi.fn();
  render(<ProgramLookControls look={{ showLogo: false }} canOperate={false} onChange={onChange} />);
  expect(pressed('Logo')).toEqual(['Off']);
  for (const button of screen.getAllByRole('button')) {
    expect(button).toBeDisabled();
    fireEvent.click(button);
  }
  expect(onChange).not.toHaveBeenCalled();
});
