import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import SourcesRoute from './sources';
import { authFetch } from '../services/api';
import type { ExternalSource } from '../services/externalSources';

const permissions = vi.hoisted(() => ({ operate: true }));

vi.mock('../services/api', () => ({ authFetch: vi.fn() }));
vi.mock('../utils/globalProgram', () => ({ useGlobalProgramId: () => ['main', vi.fn()] }));
vi.mock('../hooks/useFeatures', () => ({
  useFeatures: () => ({
    hasPermission: (name: string) => permissions.operate && name === 'alcantara:webrtc:operate',
  }),
}));

const source = (over: Partial<ExternalSource>): ExternalSource => ({
  id: 'a',
  name: 'Feed',
  transport: 'hls',
  lifecycle: 'offline',
  health: 'unknown',
  participantIdentity: null,
  lastConnectedAt: null,
  revokedAt: null,
  programIds: ['main', 'second'],
  roomProgramId: null,
  ingressId: null,
  ...over,
});

const room = { remoteParticipants: new Map(), on: vi.fn(), off: vi.fn() };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let listed: ExternalSource[];
let answer: () => Response;

beforeEach(() => {
  permissions.operate = true;
  listed = [source({})];
  answer = () => json({});
  vi.mocked(authFetch).mockImplementation(async (path) => (path === '/external-sources' ? json(listed) : answer()));
});

afterEach(async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(authFetch).mockReset();
});

const posts = () => vi.mocked(authFetch).mock.calls.filter(([path]) => path !== '/external-sources');
const press = async (name: string) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};

describe('running a source from /sources', () => {
  it('starts it on the selected program and reads the list again', async () => {
    answer = () => {
      listed = [source({ roomProgramId: 'main', ingressId: 'in-1', lifecycle: 'waiting' })];
      return json(listed[0]);
    };
    render(<SourcesRoute room={room} />);
    await press('Start Feed');
    expect(await screen.findByRole('button', { name: 'Stop Feed' })).toBeInTheDocument();
    expect(screen.getByText('on main')).toBeInTheDocument();
    expect(posts()).toEqual([
      ['/external-sources/a/start', expect.objectContaining({ method: 'POST', body: '{"programId":"main"}' })],
    ]);
    expect(screen.queryByRole('button', { name: /publish details/ })).toBeNull();
  });

  it('stops only after the operator confirms', async () => {
    listed = [source({ roomProgramId: 'second', ingressId: 'in-1' })];
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<SourcesRoute room={room} />);
    await press('Stop Feed');
    expect(posts()).toEqual([]);

    confirm.mockReturnValue(true);
    answer = () => {
      listed = [source({})];
      return json(listed[0]);
    };
    await press('Stop Feed');
    expect(await screen.findByRole('button', { name: 'Start Feed' })).toBeInTheDocument();
    expect(posts()).toEqual([['/external-sources/a/stop', { method: 'POST' }]]);
  });

  it('shows a push source its URL and key until hidden', async () => {
    listed = [source({ transport: 'whip', roomProgramId: 'second', ingressId: 'in-1' })];
    answer = () => json({ publish: { url: 'https://ingest.example/w', streamKey: 'k-123' } });
    render(<SourcesRoute room={room} />);
    await press('Show publish details for Feed');
    expect(await screen.findByText('k-123')).toBeInTheDocument();
    expect(screen.getByText('https://ingest.example/w')).toBeInTheDocument();
    expect(posts()[0][1]).toEqual(expect.objectContaining({ body: '{"programId":"second"}' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByText('k-123')).toBeNull();
  });

  it.each([
    [{ message: 'SOURCE_TRANSPORT_NOT_ENABLED' }, 'this server does not offer that source type yet.'],
    [{ message: 'Source is not assigned to that program' }, 'Source is not assigned to that program'],
    [{}, '{}'],
  ])('says why a start was refused: %j', async (body, text) => {
    answer = () => json(body, 409);
    render(<SourcesRoute room={room} />);
    await press('Start Feed');
    expect(await screen.findByRole('alert')).toHaveTextContent(`Could not start Feed: ${text}`);
  });

  it('names the status when the refusal has no body', async () => {
    answer = () => new Response('', { status: 502 });
    render(<SourcesRoute room={room} />);
    await press('Start Feed');
    expect(await screen.findByRole('alert')).toHaveTextContent('The request failed (502)');
  });

  it('reports a refused stop', async () => {
    listed = [source({ ingressId: 'in-1' })];
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    answer = () => json({ message: 'INGRESS_UNAVAILABLE' }, 503);
    render(<SourcesRoute room={room} />);
    await press('Stop Feed');
    expect(await screen.findByRole('alert')).toHaveTextContent('the ingest service is not available.');
  });

  it('offers nothing for a revoked source', async () => {
    listed = [source({ revokedAt: '2026-11-29T00:00:00Z', lifecycle: 'revoked' })];
    render(<SourcesRoute room={room} />);
    expect(await screen.findByText('Feed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start|Stop Feed/ })).toBeNull();
  });

  it('offers nothing without the operate permission', async () => {
    permissions.operate = false;
    render(<SourcesRoute room={room} />);
    expect(await screen.findByText('Feed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start Feed' })).toBeNull();
  });

  it('offers nothing on a server that does not answer roomProgramId', async () => {
    const { roomProgramId: _absent, ...older } = source({});
    listed = [older];
    render(<SourcesRoute room={room} />);
    expect(await screen.findByText('Feed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start Feed' })).toBeNull();
  });
});
