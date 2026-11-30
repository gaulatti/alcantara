import {
  renderInstructionsPage,
  wantsInstructionsPage,
} from './mcp-instructions.page';

describe('MCP instructions page (bastille#35)', () => {
  it('serves only clients that prefer text/html and send no session header', () => {
    const browser =
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    expect(wantsInstructionsPage({ accept: browser })).toBe(true);
    expect(wantsInstructionsPage({ accept: 'text/html' })).toBe(true);
    expect(
      wantsInstructionsPage({ accept: browser, 'mcp-session-id': 'x' }),
    ).toBe(false);
    expect(
      wantsInstructionsPage({ accept: 'application/json, text/event-stream' }),
    ).toBe(false);
    expect(wantsInstructionsPage({ accept: 'text/event-stream' })).toBe(false);
    expect(wantsInstructionsPage({ accept: '*/*' })).toBe(false);
    expect(wantsInstructionsPage({})).toBe(false);
    expect(
      wantsInstructionsPage({
        accept: 'text/event-stream, text/html;q=0.5',
      }),
    ).toBe(false);
  });

  it('groups capabilities by tier and escapes their text', () => {
    const html = renderInstructionsPage('https://example.test/mcp', [
      { name: 'b_write', title: 'B', description: 'writes', tier: 'W' },
      { name: 'a_read', title: 'A', description: '<x> & y', tier: 'R' },
      { name: 'c_odd', title: 'C', description: 'odd', tier: 'Z' },
    ]);
    expect(html.indexOf('Read (1)')).toBeLessThan(html.indexOf('Write (1)'));
    expect(html).toContain('Other (1)');
    expect(html).toContain('&lt;x&gt; &amp; y');
    expect(html).not.toContain('<x>');
    expect(html).toContain('https://example.test/mcp');
  });
});
