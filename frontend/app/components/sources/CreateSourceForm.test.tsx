import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CreateSourceForm } from './CreateSourceForm';
import { authFetch } from '../../services/api';

vi.mock('../../services/api', () => ({ authFetch: vi.fn() }));
// Bleecker's Select is a popover jsdom cannot open; the form only needs its value and change.
vi.mock('@gaulatti/bleecker', async (original) => ({
  ...(await original<typeof import('@gaulatti/bleecker')>()),
  Select: ({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) => (
    <select aria-label="Type" value={value} onChange={(event) => onChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const programs = () => new Response(JSON.stringify([{ programId: 'main' }, { programId: 'second' }]));
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await settle();
};
const fill = () => {
  type('Name', '  Pool feed  ');
  type('Address (public https)', ' https://media.example/live.m3u8 ');
};

const onCreated = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => programs()));
  vi.mocked(authFetch).mockResolvedValue(new Response('{}', { status: 201 }));
});
afterEach(() => {
  cleanup();
  vi.mocked(authFetch).mockReset();
  onCreated.mockReset();
  vi.unstubAllGlobals();
});

describe('adding a source', () => {
  it('registers it for the chosen programs, the selected one ticked already', async () => {
    render(<CreateSourceForm currentProgramId="main" onCreated={onCreated} />);
    await press('Add source');
    expect(screen.getByLabelText('main')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    fill();
    fireEvent.click(screen.getByLabelText('second'));
    await press('Add');
    expect(JSON.parse(vi.mocked(authFetch).mock.calls[0][1]?.body as string)).toEqual({
      name: 'Pool feed',
      transport: 'hls',
      programIds: ['main', 'second'],
      transportConfig: { url: 'https://media.example/live.m3u8' },
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Added Pool feed to main, second.');
  });

  it('registers an MP4 when that type is chosen, and can untick a program again', async () => {
    render(<CreateSourceForm currentProgramId="main" onCreated={onCreated} />);
    await press('Add source');
    fill();
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'mp4' } });
    fireEvent.click(screen.getByLabelText('second'));
    fireEvent.click(screen.getByLabelText('second'));
    await press('Add');
    expect(JSON.parse(vi.mocked(authFetch).mock.calls[0][1]?.body as string)).toMatchObject({
      transport: 'mp4',
      programIds: ['main'],
    });
  });

  it('needs at least one program', async () => {
    render(<CreateSourceForm currentProgramId="main" onCreated={onCreated} />);
    await press('Add source');
    fill();
    fireEvent.click(screen.getByLabelText('main'));
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  });

  it("keeps the form and says why when the server refuses", async () => {
    vi.mocked(authFetch).mockResolvedValue(
      new Response(JSON.stringify({ message: 'Source URL is not permitted' }), { status: 400 })
    );
    render(<CreateSourceForm currentProgramId="main" onCreated={onCreated} />);
    await press('Add source');
    fill();
    await press('Add');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not add the source: Source URL is not permitted');
    expect(screen.getByLabelText('Name')).toHaveValue('  Pool feed  ');
    expect(onCreated).not.toHaveBeenCalled();
    await press('Cancel');
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('offers a retry when the program list cannot be read', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 503 }));
    render(<CreateSourceForm currentProgramId="main" onCreated={onCreated} />);
    await press('Add source');
    expect(screen.getByRole('alert')).toHaveTextContent('The program list could not be loaded.');
    await press('Retry programs');
    expect(screen.getByLabelText('second')).not.toBeChecked();
  });
});
