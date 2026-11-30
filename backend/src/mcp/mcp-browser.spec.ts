import { wantsInstructionsPage } from './mcp-browser';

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

  it('ranks a type wildcard below an exact type and reads a bad quality as 0', () => {
    // text/* matches the event stream but not JSON; the exact text/html outranks it.
    expect(wantsInstructionsPage({ accept: 'text/html, text/*' })).toBe(true);
    expect(wantsInstructionsPage({ accept: 'text/html;q=0.5, text/*' })).toBe(
      false,
    );
    expect(
      wantsInstructionsPage({ accept: 'text/html, application/json;q=abc' }),
    ).toBe(true);
  });
});
