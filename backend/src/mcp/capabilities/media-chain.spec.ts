import type { McpContext, McpToolSpec } from '../contract';
import { MediaChainMcpTools } from './media-chain';

// alcantara#946-2: the media chain over MCP. A read never returns a key; a write is planned, then confirmed.
const ctx = {} as McpContext;
const stored = {
  renderService: null,
  renderUrl: null,
  distributeUrl: 'https://croccante.example',
  deliverUrl: 'https://copacabana.example',
  externalTargets: [],
  leaseSeconds: 90,
};

function setup() {
  const mediaChain = {
    get: jest.fn().mockResolvedValue(stored),
    put: jest.fn((_programId: string, input: object) => Promise.resolve(input)),
    getBroadcast: jest.fn().mockResolvedValue(false),
    setBroadcast: jest.fn((_programId: string, input: { enabled: boolean }) =>
      Promise.resolve(input.enabled),
    ),
    listStreamTargets: jest.fn(() =>
      Promise.resolve([
        {
          id: 'youtube',
          displayName: 'YouTube',
          service: 'youtube',
          enabled: false,
        },
      ]),
    ),
    setStreamTarget: jest.fn(
      (_programId: string, id: string, input: { enabled: boolean }) =>
        Promise.resolve([
          {
            id,
            displayName: 'YouTube',
            service: 'youtube',
            enabled: input.enabled,
          },
        ]),
    ),
  };
  const specs = new MediaChainMcpTools(
    mediaChain as never,
    { teamId: 1 } as never,
  ).specs();
  const tool = (name: string) =>
    specs.find((spec) => spec.name === name) as McpToolSpec & {
      dryRun: (args: object, context: McpContext) => Promise<any>;
      run: (args: object, context: McpContext) => Promise<any>;
    };
  return { mediaChain, tool, specs };
}

const target = {
  id: 'youtube',
  url: 'rtmps://a.rtmp.youtube.com/live2',
  secret_id: 'alcantara/targets/youtube',
  field: 'streamKey',
};

describe('MediaChainMcpTools (alcantara#946-2)', () => {
  it('registers the chain and the broadcast switch, with the program permissions and tiers', () => {
    const { tool, specs } = setup();
    expect(
      specs.map((spec) => [spec.name, spec.permission, spec.tier]),
    ).toEqual([
      ['program_get_media_chain', 'alcantara:program:read', 'R'],
      ['program_set_media_chain', 'alcantara:program:manage', 'W'],
      ['program_get_broadcast', 'alcantara:program:read', 'R'],
      ['program_set_broadcast', 'alcantara:program:manage', 'A'],
      ['program_list_stream_targets', 'alcantara:program:read', 'R'],
      ['program_set_stream_target', 'alcantara:program:manage', 'A'],
    ]);
    expect(tool('program_set_media_chain').description).toContain('dry_run');
  });

  it('reads the chain, which carries Secrets Manager references and never a key', async () => {
    const { mediaChain, tool } = setup();
    mediaChain.get.mockResolvedValue({
      ...stored,
      externalTargets: [
        {
          id: 'youtube',
          url: target.url,
          keyRef: { secretId: target.secret_id, field: target.field },
        },
      ],
      distributeUrl: 'https://croccante.example',
    });
    const outcome = await tool('program_get_media_chain').run(
      { program_id: 'modoitaliano.tv' },
      ctx,
    );
    expect(mediaChain.get).toHaveBeenCalledWith('modoitaliano.tv');
    expect(JSON.stringify(outcome)).toContain('alcantara/targets/youtube');
    expect(JSON.stringify(outcome)).not.toMatch(/"key"\s*:/);
  });

  it('plans a write as a dry run that names the roles, the lease and the target count, and writes nothing', async () => {
    const { mediaChain, tool } = setup();
    const plan = await tool('program_set_media_chain').dryRun(
      {
        program_id: 'modoitaliano.tv',
        render_service: 'alana',
        render_url: 'https://alana.example',
        distribute_url: 'https://croccante.example',
        deliver_url: 'https://copacabana.example',
        external_targets: [target],
        lease_seconds: 120,
      },
      ctx,
    );
    expect(plan.summary).toContain('roles render + distribute + deliver');
    expect(plan.summary).toContain('lease 120 s, 1 external target(s)');
    expect(plan.summary).toContain(
      'previous chain (roles distribute + deliver)',
    );
    expect(plan.affects).toEqual([
      { kind: 'program', id: 'modoitaliano.tv', name: 'modoitaliano.tv' },
    ]);
    expect(plan.recoverable).toBe(true);
    expect(mediaChain.put).not.toHaveBeenCalled();
  });

  it('refuses a plan whose role subset is not allowed, before anything is written', async () => {
    const { mediaChain, tool } = setup();
    await expect(
      tool('program_set_media_chain').dryRun(
        {
          program_id: 'modoitaliano.tv',
          render_service: 'alana',
          render_url: 'https://alana.example',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(mediaChain.put).not.toHaveBeenCalled();
  });

  it('writes the whole chain on confirm, with absent roles unset and the default lease', async () => {
    const { mediaChain, tool } = setup();
    await tool('program_set_media_chain').run(
      { program_id: 'radio.one', deliver_url: 'https://copacabana.example' },
      ctx,
    );
    expect(mediaChain.put).toHaveBeenCalledWith('radio.one', {
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      deliverUrl: 'https://copacabana.example',
      externalTargets: [],
      leaseSeconds: 90,
    });
  });

  it('writes external targets as a keyRef, never as a key', async () => {
    const { mediaChain, tool } = setup();
    await tool('program_set_media_chain').run(
      {
        program_id: 'modoitaliano.tv',
        distribute_url: 'https://croccante.example',
        deliver_url: 'https://copacabana.example',
        external_targets: [target],
      },
      ctx,
    );
    const document = mediaChain.put.mock.calls[0][1] as {
      externalTargets: unknown[];
    };
    expect(document.externalTargets).toEqual([
      {
        id: 'youtube',
        url: target.url,
        keyRef: { secretId: target.secret_id, field: target.field },
      },
    ]);
    expect(JSON.stringify(document)).not.toMatch(/"key"\s*:/);
  });

  it('describes the lease and target limits in the write shape: 30..3600 and at most 20 targets', () => {
    const { tool } = setup();
    const shape = tool('program_set_media_chain').shape as Record<
      string,
      { safeParse: (value: unknown) => { success: boolean } }
    >;
    expect(shape.lease_seconds.safeParse(29).success).toBe(false);
    expect(shape.lease_seconds.safeParse(3601).success).toBe(false);
    expect(shape.lease_seconds.safeParse(30).success).toBe(true);
    expect(
      shape.external_targets.safeParse(Array.from({ length: 21 }, () => target))
        .success,
    ).toBe(false);
    expect(shape.render_service.safeParse('copacabana').success).toBe(false);
  });

  it('reads and switches the broadcast of a program, planning before it writes', async () => {
    const { mediaChain, tool } = setup();
    expect(
      await tool('program_get_broadcast').run({ program_id: 'main' }, ctx),
    ).toMatchObject({ result: { programId: 'main', enabled: false } });
    const plan = await tool('program_set_broadcast').dryRun(
      { program_id: 'main', enabled: true },
      ctx,
    );
    expect(JSON.stringify(plan)).toContain('on (it is off now)');
    expect(mediaChain.setBroadcast).not.toHaveBeenCalled();
    expect(
      await (
        tool('program_set_broadcast') as unknown as {
          confirmTarget: (args: object, context: McpContext) => Promise<any>;
        }
      ).confirmTarget({ program_id: 'main', enabled: true }, ctx),
    ).toEqual({ id: 'main', name: 'main broadcast:off' });
    expect(
      await tool('program_set_broadcast').run(
        { program_id: 'main', enabled: true },
        ctx,
      ),
    ).toMatchObject({ result: { programId: 'main', enabled: true } });
    expect(mediaChain.setBroadcast).toHaveBeenCalledWith('main', {
      enabled: true,
    });
  });

  it('lists where a program streams to and switches one destination, planning before it writes', async () => {
    const { mediaChain, tool } = setup();
    expect(
      await tool('program_list_stream_targets').run(
        { program_id: 'main' },
        ctx,
      ),
    ).toMatchObject({
      result: {
        programId: 'main',
        targets: [{ id: 'youtube', enabled: false }],
      },
    });
    const args = {
      program_id: 'main',
      destination_id: 'youtube',
      enabled: true,
    };
    const plan = await tool('program_set_stream_target').dryRun(args, ctx);
    expect(JSON.stringify(plan)).toContain('to youtube (it is off now)');
    expect(mediaChain.setStreamTarget).not.toHaveBeenCalled();
    expect(
      await (
        tool('program_set_stream_target') as unknown as {
          confirmTarget: (args: object, context: McpContext) => Promise<any>;
        }
      ).confirmTarget(args, ctx),
    ).toEqual({ id: 'main/youtube', name: 'main to youtube:off' });
    expect(
      await tool('program_set_stream_target').run(args, ctx),
    ).toMatchObject({
      result: {
        programId: 'main',
        targets: [{ id: 'youtube', enabled: true }],
      },
    });
    expect(mediaChain.setStreamTarget).toHaveBeenCalledWith(
      'main',
      'youtube',
      { enabled: true },
      1,
    );
  });
});
