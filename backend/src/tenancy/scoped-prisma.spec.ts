import type { PrismaClient } from '@prisma/client';
import { forTeam, SCOPED_TENANT_MODELS } from './scoped-prisma';
import { TENANCY_CLASSIFICATION } from './tenancy-classification';

// gaulatti/alcantara#150 on a stand-in client: how the team-scoped client rewrites the arguments of each call before
// Prisma runs it. What PostgreSQL then returns for those arguments is in scoped-prisma.db.spec.ts.

type Hook = (params: {
  model: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
}) => Promise<unknown>;

const TEAM = 7;

function scoped(teamId = TEAM) {
  let hook: Hook | undefined;
  let name: string | undefined;
  const $extends = jest.fn(
    (extension: {
      name: string;
      query: { $allModels: { $allOperations: Hook } };
    }) => {
      name = extension.name;
      hook = extension.query.$allModels.$allOperations;
      return 'extended';
    },
  );
  const client = forTeam({ $extends } as unknown as PrismaClient, teamId);
  // What the hook hands to Prisma for one call.
  const run = async (model: string, operation: string, args: unknown) => {
    const query = jest.fn((sent: unknown) => Promise.resolve(sent));
    await hook!({ model, operation, args, query });
    expect(query).toHaveBeenCalledTimes(1);
    return query.mock.calls[0][0] as Record<string, unknown>;
  };
  return { client, name: () => name, run };
}

describe('forTeam', () => {
  it('scopes every model the classification calls tenant, and no other', () => {
    expect([...SCOPED_TENANT_MODELS].sort()).toEqual(
      Object.entries(TENANCY_CLASSIFICATION)
        .filter(([, tenancy]) => tenancy.kind === 'tenant')
        .map(([model]) => model)
        .sort(),
    );
    for (const model of ['Song', 'Scene', 'MediaLabel', 'Instant', 'Stinger']) {
      expect(SCOPED_TENANT_MODELS).toContain(model);
    }
    for (const model of ['ProgramState', 'ProgramBranding']) {
      expect(SCOPED_TENANT_MODELS).not.toContain(model);
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects the team id %p, extending nothing',
    (teamId) => {
      const $extends = jest.fn();
      expect(() =>
        forTeam({ $extends } as unknown as PrismaClient, teamId),
      ).toThrow(new Error('A team id must be a positive integer.'));
      expect($extends).not.toHaveBeenCalled();
    },
  );

  it('returns the client extended under the name of its team', () => {
    const { client, name } = scoped();
    expect(client).toBe('extended');
    expect(name()).toBe(`team-${TEAM}`);
  });

  it.each([
    'findMany',
    'findFirst',
    'findUnique',
    'count',
    'delete',
    'deleteMany',
  ])(
    "ANDs the team into the caller's where on %s, whatever the where holds",
    async (operation) => {
      const { run } = scoped();
      await expect(run('ExternalSource', operation, {})).resolves.toEqual({
        where: { AND: [{ teamId: TEAM }] },
      });
      await expect(
        run('ExternalSource', operation, {
          where: { name: 'x', teamId: 8 },
          take: 2,
        }),
      ).resolves.toEqual({
        where: { name: 'x', teamId: 8, AND: [{ teamId: TEAM }] },
        take: 2,
      });
      await expect(
        run('ExternalSource', operation, { where: { AND: { name: 'x' } } }),
      ).resolves.toEqual({
        where: { AND: [{ name: 'x' }, { teamId: TEAM }] },
      });
      await expect(
        run('ExternalSource', operation, {
          where: { AND: [{ name: 'x' }, { transport: 'srt' }] },
        }),
      ).resolves.toEqual({
        where: { AND: [{ name: 'x' }, { transport: 'srt' }, { teamId: TEAM }] },
      });
    },
  );

  it.each(['update', 'updateMany'])(
    'scopes the where of %s and keeps the row in this team',
    async (operation) => {
      const { run } = scoped();
      await expect(
        run('ExternalSource', operation, {
          where: { id: 'a' },
          data: { teamId: 8, health: 'ok' },
        }),
      ).resolves.toEqual({
        where: { id: 'a', AND: [{ teamId: TEAM }] },
        data: { teamId: TEAM, health: 'ok' },
      });
    },
  );

  it('stores this team on create, createMany (one row or a list) and both sides of an upsert', async () => {
    const { run } = scoped();
    await expect(
      run('ExternalSource', 'create', { data: { name: 'a', teamId: 8 } }),
    ).resolves.toEqual({ data: { name: 'a', teamId: TEAM } });
    await expect(
      run('ExternalSource', 'createMany', {
        data: [{ name: 'a', teamId: 8 }, { name: 'b' }],
        skipDuplicates: true,
      }),
    ).resolves.toEqual({
      data: [
        { name: 'a', teamId: TEAM },
        { name: 'b', teamId: TEAM },
      ],
      skipDuplicates: true,
    });
    await expect(
      run('ExternalSource', 'createMany', { data: { name: 'c', teamId: 8 } }),
    ).resolves.toEqual({ data: { name: 'c', teamId: TEAM } });
    await expect(
      run('ExternalSource', 'upsert', {
        where: { id: 'a' },
        create: { name: 'a', teamId: 8 },
        update: { teamId: 8 },
      }),
    ).resolves.toEqual({
      where: { id: 'a', AND: [{ teamId: TEAM }] },
      create: { name: 'a', teamId: TEAM },
      update: { teamId: TEAM },
    });
  });

  it.each([
    'aggregate',
    'groupBy',
    'findFirstOrThrow',
    'findUniqueOrThrow',
    'createManyAndReturn',
  ])(
    'refuses %s on a tenant model rather than run it unscoped',
    async (operation) => {
      const { run } = scoped();
      await expect(run('ExternalSource', operation, {})).rejects.toThrow(
        `Operation ${operation} is not scoped to a team and is refused on a tenant model.`,
      );
    },
  );

  it('passes the arguments of a model that is not a tenant model through untouched', async () => {
    const { run } = scoped();
    const args = { where: { subject: 's' }, data: { teamId: 8 } };
    for (const operation of ['findMany', 'aggregate', 'updateMany'])
      await expect(run('OperatorPreference', operation, args)).resolves.toBe(
        args,
      );
  });
});
