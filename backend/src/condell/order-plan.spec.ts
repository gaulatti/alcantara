import {
  planOrders,
  programPageUrl,
  renderPageUrl,
  RENDER_PROFILE,
} from './order-plan';
import {
  COPACABANA_INGEST,
  CROCCANTE_INGEST,
  TEMPLATE_URL,
  TV_ENDPOINTS,
  fifthBellManifest,
  fullTvProgram,
} from './condell.testing';

const PUBLISH = {
  provider: 'aws-secretsmanager' as const,
  secret_id: 'alcantara/condell/publish-pat',
  field: 'token',
};
const GENERATION = 42;
const ingest = { DELIVER: COPACABANA_INGEST, DISTRIBUTE: CROCCANTE_INGEST };
const ALL_ROLES = new Set<'DELIVER' | 'DISTRIBUTE' | 'RENDER'>([
  'DELIVER',
  'DISTRIBUTE',
  'RENDER',
]);
const plan = (
  program = fullTvProgram(),
  overrides: {
    ingest?: Partial<typeof ingest>;
    available?: ReadonlySet<'DELIVER' | 'DISTRIBUTE' | 'RENDER'>;
  } = {},
) =>
  planOrders({
    program,
    generation: GENERATION,
    publishRef: PUBLISH,
    available: overrides.available ?? ALL_ROLES,
    ingest: overrides.ingest ?? ingest,
  });

describe('planOrders (alcantara#946-3)', () => {
  it('sends the slate labels on the distribute order only, and none when the program set none', () => {
    const labels = { 'slate.title': 'ModoItaliano.tv', 'slate.tone': 'off' };
    const withSlate = plan({ ...fullTvProgram(), slateLabels: labels }).orders;
    expect(withSlate.find((entry) => entry.role === 'DISTRIBUTE')?.order.labels).toEqual(labels);
    expect(withSlate.filter((entry) => entry.order.labels)).toHaveLength(1);
    expect(plan({ ...fullTvProgram(), slateLabels: {} }).orders.some((entry) => entry.order.labels)).toBe(false);
  });

  it('derives the exact order bodies and targets of render + distribute + deliver', () => {
    const result = plan();
    expect(result.skipped).toEqual([]);
    expect(result.orders.map((entry) => [entry.role, entry.endpoint])).toEqual([
      ['DELIVER', TV_ENDPOINTS.copacabana],
      ['DISTRIBUTE', TV_ENDPOINTS.croccante],
      ['RENDER', TV_ENDPOINTS.alana],
    ]);
    const [deliver, distribute, render] = result.orders.map(
      (entry) => entry.order,
    );
    expect(deliver).toEqual({
      stream_id: 'modoitaliano.tv',
      role: 'DELIVER',
      generation: GENERATION,
      lease_seconds: 90,
      deliver: { kind: 'TV', hls: true, icecast_aac: false },
    });
    expect(distribute).toEqual({
      stream_id: 'modoitaliano.tv',
      role: 'DISTRIBUTE',
      generation: GENERATION,
      lease_seconds: 90,
      distribute: {},
      outputs: [
        {
          id: 'copacabana',
          url: COPACABANA_INGEST,
          key_ref: PUBLISH,
        },
        {
          id: 'youtube',
          url: 'rtmps://a.rtmp.youtube.com/live2',
          key_ref: {
            provider: 'aws-secretsmanager',
            secret_id: 'alcantara/targets/youtube',
            field: 'streamKey',
          },
        },
      ],
    });
    expect(render).toEqual({
      stream_id: 'modoitaliano.tv',
      role: 'RENDER',
      generation: GENERATION,
      lease_seconds: 90,
      render: { web: { url: programPageUrl('modoitaliano.tv') }, ...RENDER_PROFILE },
      outputs: [{ id: 'croccante', url: CROCCANTE_INGEST, key_ref: PUBLISH }],
    });
  });

  it('sends only the publish credential to a target and never an inline key', () => {
    const orders = plan().orders.map((entry) => entry.order);
    for (const order of orders)
      for (const target of order.outputs ?? []) {
        expect(target).not.toHaveProperty('key');
        expect(target.key_ref.secret_id).not.toMatch(/service-pat/);
      }
    const publishTargets = orders
      .flatMap((order) => order.outputs ?? [])
      .filter((target) => target.key_ref.secret_id === PUBLISH.secret_id);
    expect(publishTargets.map((target) => target.id)).toEqual([
      'copacabana',
      'croccante',
    ]);
  });

  it('derives distribute + deliver: distribute outputs to the copacabana target only', () => {
    const program = fullTvProgram('tv.only', {
      renderService: null,
      renderUrl: null,
      externalTargets: [],
    });
    const result = plan(program);
    expect(result.orders.map((entry) => entry.role)).toEqual([
      'DELIVER',
      'DISTRIBUTE',
    ]);
    expect(result.orders[1].order.outputs).toEqual([
      { id: 'copacabana', url: COPACABANA_INGEST, key_ref: PUBLISH },
    ]);
  });

  it('derives deliver only with no outputs', () => {
    const program = fullTvProgram('deliver.only', {
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      externalTargets: [],
    });
    const result = plan(program);
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0].order).toEqual({
      stream_id: 'deliver.only',
      role: 'DELIVER',
      generation: GENERATION,
      lease_seconds: 90,
      deliver: { kind: 'TV', hls: true, icecast_aac: false },
    });
    expect(result.orders[0].order).not.toHaveProperty('outputs');
  });

  it('derives render + deliver: render outputs to the copacabana target when there is no distribute', () => {
    const program = fullTvProgram('render.deliver', {
      distributeUrl: null,
      externalTargets: [],
    });
    const result = plan(program);
    expect(result.orders.map((entry) => entry.role)).toEqual([
      'DELIVER',
      'RENDER',
    ]);
    expect(result.orders[1].order.outputs).toEqual([
      { id: 'copacabana', url: COPACABANA_INGEST, key_ref: PUBLISH },
    ]);
  });

  it('derives a radio render from the program id with a radio automation source', () => {
    const program = fullTvProgram('radio.one', {
      renderService: 'palazzo',
      renderUrl: 'https://palazzo.example',
      distributeUrl: null,
      externalTargets: [],
    });
    program.type = 'radio';
    const result = plan({ ...program, templateUrl: null });
    const render = result.orders.find((entry) => entry.role === 'RENDER');
    expect(render?.order.render).toEqual({
      radio_automation: { ref: 'radio.one' },
      ...RENDER_PROFILE,
    });
    expect(
      result.orders.find((entry) => entry.role === 'DELIVER')?.order.deliver,
    ).toEqual({
      kind: 'RADIO',
      hls: false,
      icecast_aac: true,
    });
  });

  it('renders the program page, whether or not the program has a template', () => {
    const program = fullTvProgram('modoitaliano.tv', { externalTargets: [] });
    for (const templateUrl of [null, 'https://templates.example/manifest.json']) {
      const render = plan({ ...program, templateUrl }).orders.find(
        (entry) => entry.role === 'RENDER',
      );
      expect(render?.order.render).toEqual({
        web: { url: 'https://alcantara.gaulatti.com/program/modoitaliano.tv' },
        ...RENDER_PROFILE,
      });
    }
  });

  it('renders the show template page of a verified manifest, with both runtime parameters (alcantara#951-1)', () => {
    const program = fullTvProgram('fifthbell', { externalTargets: [] });
    const render = plan({
      ...program,
      templateManifest: fifthBellManifest(),
    }).orders.find((entry) => entry.role === 'RENDER');
    expect(render?.order.render).toEqual({
      web: {
        url: 'https://cdn.fifthbell.com/html/program-releases/0.1.90/index.html?programId=fifthbell&apiBaseUrl=https%3A%2F%2Fapi.alcantara.gaulatti.com',
      },
      ...RENDER_PROFILE,
    });
  });

  it('sets the runtime parameters under the names the manifest declares', () => {
    const manifest = {
      entrypointUrl: 'https://templates.example/page?theme=dark',
      control: {
        runtimeParameters: { programId: 'pid', apiBaseUrl: 'api_origin' },
      },
    };
    expect(
      renderPageUrl({ ...fullTvProgram('show.one'), templateManifest: manifest }),
    ).toBe(
      'https://templates.example/page?theme=dark&pid=show.one&api_origin=https%3A%2F%2Fapi.alcantara.gaulatti.com',
    );
  });

  it('renders the program page of a show whose template is not verified, or has no manifest', () => {
    const program = fullTvProgram('fifthbell', { externalTargets: [] });
    expect(renderPageUrl(program)).toBe(
      'https://alcantara.gaulatti.com/program/fifthbell',
    );
  });

  it('still sends no web render for a radio program that has a verified manifest', () => {
    const program = fullTvProgram('radio.manifest', { externalTargets: [] });
    const result = plan({
      ...program,
      type: 'radio',
      templateManifest: fifthBellManifest(),
    });
    expect(result.skipped).toEqual([{ role: 'RENDER', reason: 'no-template' }]);
    expect(result.orders.map((entry) => entry.role)).not.toContain('RENDER');
  });

  it('skips a web render of a radio-only program, and reports it', () => {
    const program = fullTvProgram('radio.only', { externalTargets: [] });
    program.type = 'radio';
    const result = plan(program);
    expect(result.orders.map((entry) => entry.role)).toEqual([
      'DELIVER',
      'DISTRIBUTE',
    ]);
    expect(result.skipped).toEqual([{ role: 'RENDER', reason: 'no-template' }]);
  });

  it('skips an order whose next hop has no ingest address, and reports it', () => {
    const result = plan(fullTvProgram(), { ingest: {} });
    expect(result.orders).toEqual([
      expect.objectContaining({ role: 'DELIVER' }),
    ]);
    expect(result.skipped).toEqual([
      { role: 'DISTRIBUTE', reason: 'no-ingest-url' },
      { role: 'RENDER', reason: 'no-ingest-url' },
    ]);
  });

  it('sends a render to the copacabana ingest when distribute is absent and deliver has an address', () => {
    const program = fullTvProgram('render.copa', {
      distributeUrl: null,
      externalTargets: [],
    });
    const result = plan(program, { ingest: { DELIVER: COPACABANA_INGEST } });
    expect(result.skipped).toEqual([]);
    expect(
      result.orders.find((entry) => entry.role === 'RENDER')?.order.outputs,
    ).toEqual([{ id: 'copacabana', url: COPACABANA_INGEST, key_ref: PUBLISH }]);
  });

  it('skips a render whose distribute hop has no ingest address, when distribute is configured', () => {
    const result = plan(fullTvProgram(), {
      ingest: { DELIVER: COPACABANA_INGEST },
    });
    expect(result.skipped).toEqual([
      { role: 'RENDER', reason: 'no-ingest-url' },
    ]);
  });

  it('marks a role its endpoint does not serve as legacy, and sends nothing for it', () => {
    const result = plan(fullTvProgram(), {
      available: new Set(['DISTRIBUTE', 'RENDER']),
    });
    expect(result.skipped).toContainEqual({
      role: 'DELIVER',
      reason: 'legacy',
    });
    expect(result.orders.map((entry) => entry.role)).not.toContain('DELIVER');
  });

  it('does not send a distribute whose copacabana hop is legacy, and so not a render into it', () => {
    const result = plan(fullTvProgram(), {
      available: new Set(['DISTRIBUTE', 'RENDER']),
    });
    expect(result.orders).toEqual([]);
    expect(result.skipped).toEqual([
      { role: 'DELIVER', reason: 'legacy' },
      { role: 'DISTRIBUTE', reason: 'no-ingest-url' },
      { role: 'RENDER', reason: 'no-ingest-url' },
    ]);
  });

  it('marks a distribute its endpoint does not serve as legacy, and does not send the render into it', () => {
    const result = plan(fullTvProgram(), {
      available: new Set(['DELIVER', 'RENDER']),
    });
    expect(result.orders.map((entry) => entry.role)).toEqual(['DELIVER']);
    expect(result.skipped).toEqual([
      { role: 'DISTRIBUTE', reason: 'legacy' },
      { role: 'RENDER', reason: 'no-ingest-url' },
    ]);
  });

  it('marks a render its endpoint does not serve as legacy', () => {
    const result = plan(fullTvProgram(), {
      available: new Set(['DELIVER', 'DISTRIBUTE']),
    });
    expect(result.orders.map((entry) => entry.role)).toEqual([
      'DELIVER',
      'DISTRIBUTE',
    ]);
    expect(result.skipped).toEqual([{ role: 'RENDER', reason: 'legacy' }]);
  });

  it('marks a distribute of a chain with no deliver as sent without a copacabana output', () => {
    const program = fullTvProgram('no.deliver', {
      deliverUrl: null,
      renderService: null,
      renderUrl: null,
    });
    const result = plan(program, { ingest: {} });
    expect(result.orders.map((entry) => entry.role)).toEqual(['DISTRIBUTE']);
    expect(result.orders[0].order.outputs).toEqual([
      expect.objectContaining({ id: 'youtube' }),
    ]);
  });

  it('marks a render with no next hop as skipped when deliver is not configured either', () => {
    const program = fullTvProgram('render.alone', {
      deliverUrl: null,
      distributeUrl: null,
      externalTargets: [],
    });
    const result = plan(program, { ingest: {} });
    expect(result.orders).toEqual([]);
    expect(result.skipped).toEqual([
      { role: 'RENDER', reason: 'no-ingest-url' },
    ]);
  });
});
