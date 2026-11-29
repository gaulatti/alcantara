/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/unbound-method -- tool answers are untyped JSON. */
import { z } from 'zod';
import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { principalWith, specNamed } from './capabilities.testing';
import { RoutesMcpTools } from './routes';

// gaulatti/alcantara#899: the capability reads the routes, plans each change from the routes as
// they are now and confirms with that version. The rules (Program only through TAKE, all or none,
// the 409 on a stale version) are pinned in the service and HTTP specs.

const ctx = { principal: principalWith(ALCANTARA_PERMISSIONS.program.operate) };
const routes = { get: jest.fn(), update: jest.fn(), take: jest.fn() };
const specs = new RoutesMcpTools(routes as never).specs();
const read = specNamed(specs, 'program_get_routes');
const update = specNamed(specs, 'program_update_route');
const take = specNamed(specs, 'program_take_routes');

const route = (previewVideo: boolean, previewAudio: boolean) => ({
  previewVideo,
  previewAudio,
  programVideo: false,
  programAudio: false,
  audioFollowsVideo: false,
});
const current = {
  programId: 'main',
  version: 7,
  sources: [
    { sourceKey: 'guest:1', online: 'connected', route: route(true, false) },
    { sourceKey: 'guest:2', online: 'offline', route: route(false, true) },
    { sourceKey: 'guest:3', online: 'connected', route: route(false, false) },
    { sourceKey: 'guest:4', online: 'connected', route: null },
  ],
};

beforeEach(() => {
  jest.resetAllMocks();
  routes.get.mockResolvedValue(current);
});

describe('routes MCP tools (#899)', () => {
  it('reads on program.read and changes on program.operate as A rows', () => {
    expect(read.tier).toBe('R');
    expect(read.permission).toBe(ALCANTARA_PERMISSIONS.program.read);
    for (const spec of [update, take]) {
      expect(spec.tier).toBe('A');
      expect(spec.permission).toBe(ALCANTARA_PERMISSIONS.program.operate);
    }
  });

  it('reads the routes from the service', async () => {
    const outcome = await read.run({ program_id: 'main' }, ctx);
    expect(routes.get).toHaveBeenCalledWith('main');
    expect(JSON.stringify(outcome.result)).toContain('"version":7');
  });

  it('only lets an update take a source off Program, never on', () => {
    const ok = (extra: object) =>
      z
        .object(update.shape)
        .safeParse({ program_id: 'main', source_key: 'guest:1', ...extra })
        .success;
    expect(ok({ program_video: false, program_audio: false })).toBe(true);
    expect(ok({ program_video: true })).toBe(false);
    expect(ok({ program_audio: true })).toBe(false);
    expect(ok({ source_key: '' })).toBe(false);
  });

  it('plans an update with only the given fields, and warns when it takes a source off air', async () => {
    const preview = await update.dryRun!(
      { program_id: 'main', source_key: 'guest:1', preview_audio: true },
      ctx,
    );
    expect(preview.summary).toBe(
      'Changes guest:1 on main (routes v7): {"previewAudio":true}.',
    );
    expect(preview.affects).toEqual([
      { kind: 'source_route', id: 'guest:1', name: 'guest:1' },
    ]);
    expect(preview.onAir).toBe(true);

    for (const off of [{ program_video: false }, { program_audio: false }]) {
      const plan = await update.dryRun!(
        { program_id: 'main', source_key: 'guest:1', ...off },
        ctx,
      );
      expect(plan.summary).toContain('changes what is on air at once');
    }
  });

  it('confirms an update against the source and the routes version', async () => {
    const target = await update.confirmTarget!(
      { program_id: 'main', source_key: 'guest:2' },
      ctx,
    );
    expect(target).toEqual({
      id: 'main/guest:2',
      name: 'guest:2 at routes v7',
    });
  });

  it('runs an update with the loaded version and the given fields only', async () => {
    routes.update.mockResolvedValue({ ...current, version: 8 });
    const outcome = await update.run(
      {
        program_id: 'main',
        source_key: 'guest:1',
        preview_video: false,
        program_video: false,
        audio_follows_video: true,
      },
      ctx,
    );
    expect(routes.update).toHaveBeenCalledWith('main', 'guest:1', {
      version: 7,
      previewVideo: false,
      programVideo: false,
      audioFollowsVideo: true,
    });
    expect(outcome.audit).toEqual({ target: 'main/guest:1' });
    expect(JSON.stringify(outcome.result)).toContain('"version":8');
  });

  it('takes 1 to 16 listed sources', () => {
    const ok = (source_keys: string[]) =>
      z.object(take.shape).safeParse({ program_id: 'main', source_keys })
        .success;
    expect(ok([])).toBe(false);
    expect(ok(['guest:1'])).toBe(true);
    expect(ok(Array.from({ length: 16 }, (_, i) => `guest:${i}`))).toBe(true);
    expect(ok(Array.from({ length: 17 }, (_, i) => `guest:${i}`))).toBe(false);
  });

  it('plans a TAKE of every source with a Preview field on when none is listed', async () => {
    const plan = await take.dryRun!({ program_id: 'main' }, ctx);
    expect(plan.summary).toBe(
      'Puts on Program, from Preview, on main (routes v7): guest:1 (Preview V-), guest:2 (Preview -A). It changes what is on air at once.',
    );
    expect(plan.affects.map(({ id }) => id)).toEqual(['guest:1', 'guest:2']);
    expect(plan.recoverable).toBe(true);
  });

  it('plans a TAKE of the listed sources, naming an unknown one plainly', async () => {
    const plan = await take.dryRun!(
      { program_id: 'main', source_keys: ['guest:3', 'guest:4', 'external:x'] },
      ctx,
    );
    expect(plan.summary).toContain(
      'guest:3 (Preview --), guest:4 (Preview --), external:x (Preview --)',
    );
  });

  it('says a TAKE with nothing on Preview will be refused', async () => {
    routes.get.mockResolvedValue({ ...current, sources: [current.sources[3]] });
    const plan = await take.dryRun!({ program_id: 'main' }, ctx);
    expect(plan.summary).toBe(
      'Nothing on Preview to take on main: the TAKE will be refused.',
    );
    expect(plan.affects).toEqual([]);
  });

  it('confirms a TAKE against the routes version and runs it with that version', async () => {
    expect(await take.confirmTarget!({ program_id: 'main' }, ctx)).toEqual({
      id: 'main',
      name: 'main routes v7',
    });
    routes.take.mockResolvedValue({ ...current, version: 8 });
    await take.run({ program_id: 'main' }, ctx);
    expect(routes.take).toHaveBeenLastCalledWith('main', { version: 7 });
    const outcome = await take.run(
      { program_id: 'main', source_keys: ['guest:1'] },
      ctx,
    );
    expect(routes.take).toHaveBeenLastCalledWith('main', {
      version: 7,
      sourceKeys: ['guest:1'],
    });
    expect(outcome.audit).toEqual({ target: 'main' });
  });
});

describe('RoutesMcpTools decorator metadata under an unresolved circular import', () => {
  it('records Object for a RoutesService that is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('../../routes/routes.service', () => ({}));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { RoutesMcpTools: Isolated } = require('./routes');
      expect(Reflect.getMetadata('design:paramtypes', Isolated)).toEqual([
        Object,
      ]);
    });
  });
});
