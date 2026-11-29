import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import type { McpToolSpec } from '../contract';
import { SourcePanMcpTools } from './source-pan';

// gaulatti/alcantara#902 (pan): the MCP tools carry the HTTP permissions and the tiers that
// put a dry run and a confirm in front of anything that can go on air. Names are fictional.

const ctx = {} as never;

function byName(specs: McpToolSpec[], name: string): McpToolSpec {
  const spec = specs.find((candidate) => candidate.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  return spec;
}

describe('pan MCP tools', () => {
  const pans = { list: jest.fn(), set: jest.fn() };
  const specs = [...new SourcePanMcpTools(pans as never).specs()];

  beforeEach(() => jest.clearAllMocks());

  it('reads pan with program.read and writes nothing', () => {
    const spec = byName(specs, 'program_get_pan');
    expect(spec.tier).toBe('R');
    expect(spec.permission).toBe(ALCANTARA_PERMISSIONS.program.read);
  });

  it('sets pan with program.operate as a W write that is not on air', async () => {
    const spec = byName(specs, 'program_set_pan');
    expect(spec.tier).toBe('W');
    expect(spec.permission).toBe(ALCANTARA_PERMISSIONS.program.operate);
    const plan = await spec.dryRun!(
      { program_id: 'show-1', source_key: 'guest:2', pan: -0.5 } as never,
      ctx,
    );
    expect(plan.onAir).toBe(false);
    expect(plan.summary).toMatch(/to -0.5/);
    expect(plan.summary).toMatch(/Radio air stays mono/);
  });

  it('sets pan through the service with the value as given', async () => {
    const spec = byName(specs, 'program_set_pan');
    await spec.run(
      { program_id: 'show-1', source_key: 'guest:2', pan: 0.25 } as never,
      ctx,
    );
    expect(pans.set).toHaveBeenCalledWith('show-1', 'guest:2', 0.25);
  });

  it('gets pan through the service', async () => {
    const spec = byName(specs, 'program_get_pan');
    await spec.run({ program_id: 'show-1' } as never, ctx);
    expect(pans.list).toHaveBeenCalledWith('show-1');
  });

  it('refuses a pan outside [-1, 1] and a malformed source key before any write', () => {
    const shape = byName(specs, 'program_set_pan').shape as Record<
      string,
      { safeParse: (v: unknown) => { success: boolean } }
    >;
    expect(shape.pan.safeParse(1.5).success).toBe(false);
    expect(shape.pan.safeParse(-1).success).toBe(true);
    expect(shape.source_key.safeParse('guest:9').success).toBe(false);
    expect(shape.source_key.safeParse('guest:6').success).toBe(true);
  });
});
