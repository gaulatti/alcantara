import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoutesPanel, sourceLabel } from './RoutesPanel';
import type { ProgramRoutes } from '../../models/routes';

// gaulatti/alcantara#899: the routes panel against a stand-in API.
const api = vi.hoisted(() => ({ calls: [] as Array<{ path: string; init?: RequestInit }>, answer: null as null | ((path: string, init?: RequestInit) => Response) }));
vi.mock('../../services/api', () => ({
  authFetch: (path: string, init?: RequestInit) => {
    // The per-source pan read (#902) is not a routes call: it answers with no stored pans, so the routes calls keep their order.
    if (path.endsWith('/pan')) return Promise.resolve(Response.json({ programId: 'tv-demo', pans: [] }));
    api.calls.push({ path, init });
    return Promise.resolve(api.answer!(path, init));
  }
}));

const EXTERNAL = 'external:0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b' as const;
const routesOf = (version: number, overrides: Partial<ProgramRoutes['sources'][number]['route']> = {}): ProgramRoutes => ({
  programId: 'tv-demo',
  version,
  sources: [
    {
      sourceKey: 'guest:2',
      online: 'connected',
      route: {
        sourceKey: 'guest:2',
        previewVideo: true,
        previewAudio: false,
        programVideo: false,
        programAudio: false,
        audioFollowsVideo: false,
        updatedAt: '2026-11-29T00:00:00.000Z',
        ...overrides
      }
    },
    { sourceKey: EXTERNAL, online: 'offline', route: null }
  ]
});
const bodyOf = (index: number) => JSON.parse(String(api.calls[index].init?.body)) as Record<string, unknown>;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  api.calls = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('RoutesPanel', () => {
  it('names a guest by its slot and an external source by its id', () => {
    expect(sourceLabel('guest:3')).toBe('Slot 3');
    expect(sourceLabel(EXTERNAL)).toBe('Source 0b8e6f7a');
  });

  it('lists the sources, sets a Preview field with the version it started from, and takes the routes', async () => {
    api.answer = (path, init) => {
      if (!init?.method) return Response.json(routesOf(4));
      if (init.method === 'PATCH') return Response.json(routesOf(5, { previewAudio: true }));
      return Response.json(routesOf(6, { previewAudio: true, programVideo: true, programAudio: true }));
    };
    render(<RoutesPanel programId='tv-demo' canOperate />);
    await flush();
    expect(screen.getByLabelText('Slot 2')).toBeTruthy();
    expect(screen.getByLabelText('Program for Source 0b8e6f7a').textContent).toContain('no route');
    expect(screen.getByText('offline')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Audio for Slot 2'));
    await flush();
    expect(api.calls[1].path).toBe('/program/tv-demo/routes/guest%3A2');
    expect(bodyOf(1)).toEqual({ version: 4, previewAudio: true });

    fireEvent.click(screen.getByRole('button', { name: 'TAKE routes' }));
    await flush();
    expect(api.calls[2].path).toBe('/program/tv-demo/routes/take');
    expect(bodyOf(2)).toEqual({ version: 5 });
    expect(screen.getByLabelText('Program for Slot 2').textContent).toBe('VA');

    fireEvent.click(screen.getByRole('button', { name: 'Off Program' }));
    await flush();
    expect(bodyOf(3)).toEqual({ version: 6, programVideo: false, programAudio: false });
  });

  it('adopts the current routes after a stale version, and says so', async () => {
    api.answer = (_path, init) =>
      init?.method ? Response.json({ message: 'The routes changed', routes: routesOf(9) }, { status: 409 }) : Response.json(routesOf(4));
    render(<RoutesPanel programId='tv-demo' canOperate />);
    await flush();
    fireEvent.click(screen.getByLabelText('AFV for Slot 2'));
    await flush();
    expect(screen.getByText(/changed meanwhile/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Video for Slot 2'));
    await flush();
    expect(bodyOf(2).version).toBe(9);
  });

  it('lists why a TAKE was refused', async () => {
    api.answer = (_path, init) =>
      init?.method
        ? Response.json(
            { message: 'Not every source is ready', checks: [{ sourceKey: 'guest:2', ready: true }, { sourceKey: EXTERNAL, ready: false, reason: 'no picture yet' }, { sourceKey: 'guest:4', ready: false }] },
            { status: 409 }
          )
        : Response.json(routesOf(4));
    render(<RoutesPanel programId='tv-demo' canOperate />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'TAKE routes' }));
    await flush();
    expect(screen.getByText('TAKE refused: not every source is ready.')).toBeTruthy();
    expect(screen.getByLabelText('Not ready').textContent).toContain('Source 0b8e6f7a: no picture yet');
    expect(screen.getByLabelText('Not ready').textContent).toContain('Slot 4: not ready');
  });

  it('shows any other refusal as it comes, and an unreadable one by its status', async () => {
    let answer = Response.json({ message: 'previewVideo is true or false' }, { status: 400 });
    api.answer = (_path, init) => (init?.method ? answer : Response.json(routesOf(4)));
    render(<RoutesPanel programId='tv-demo' canOperate />);
    await flush();
    fireEvent.click(screen.getByLabelText('Video for Slot 2'));
    await flush();
    expect(screen.getByText('previewVideo is true or false')).toBeTruthy();
    answer = new Response('', { status: 502 });
    fireEvent.click(screen.getByLabelText('Video for Slot 2'));
    await flush();
    expect(screen.getByText('Request failed (502)')).toBeTruthy();
    answer = new Response('Bad gateway', { status: 502 });
    fireEvent.click(screen.getByLabelText('Video for Slot 2'));
    await flush();
    expect(screen.getByText('Bad gateway')).toBeTruthy();
  });

  it('says when the routes cannot be loaded, refreshes them, and offers nothing without operate', async () => {
    api.answer = () => Response.json({ message: 'Program not found' }, { status: 404 });
    render(<RoutesPanel programId='gone' canOperate />);
    expect(screen.getByRole('status').textContent).toBe('Loading routes…');
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('Program not found');
    cleanup();
    api.answer = () => Response.json({ ...routesOf(1), sources: [] });
    render(<RoutesPanel programId='tv-demo' canOperate={false} />);
    await flush();
    expect(screen.getByText(/No sources yet/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'TAKE routes' }) as HTMLButtonElement).disabled).toBe(true);
    const before = api.calls.length;
    await act(async () => { vi.advanceTimersByTime(3_000); await Promise.resolve(); });
    expect(api.calls.length).toBe(before + 1);
  });

  it('shows an error body with no message as its text, and offers no TAKE with nothing on Preview', async () => {
    api.answer = (_path, init) =>
      init?.method
        ? new Response(JSON.stringify({ error: 'teapot' }), { status: 418 })
        : Response.json(routesOf(4, { previewVideo: false, previewAudio: false, programVideo: true }));
    render(<RoutesPanel programId='tv-demo' canOperate />);
    await flush();
    expect((screen.getByRole('button', { name: 'TAKE routes' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Video for Slot 2'));
    await flush();
    expect(screen.getByText('{"error":"teapot"}')).toBeTruthy();
  });
});
