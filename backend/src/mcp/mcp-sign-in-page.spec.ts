import {
  SIGN_IN_FRAME,
  SIGN_IN_PRODUCT,
  htmlEscape,
  renderConsentPage,
  renderRefusedPage,
  renderSignInPage,
} from './mcp-sign-in-page';

// Issue #962: the pinned frame, copied from the ticket text (not from the module).
const PINNED = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>{{TITLE}} · {{PRODUCT}}</title>
<style>
:root{--bg:#f9f6f2;--card:#ffffff;--text:#2d2d2d;--muted:#595959;--line:rgba(230,213,184,.7);--accent:#2c5784;--on-accent:#ffffff;--warn:#a65d57;--shadow:0 2px 5px rgba(26,55,77,.045),0 18px 42px -22px rgba(26,55,77,.24)}
@media (prefers-color-scheme:dark){:root{--bg:#0d1821;--card:#182533;--text:#f0f4f8;--muted:#b8c5d6;--line:rgba(184,197,214,.18);--accent:#5ba3f5;--on-accent:#0d1821;--warn:#d47b75;--shadow:none}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:14px/1.55 'Encode Sans',ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:420px;padding:32px;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}
.product{margin:0 0 24px;font-size:11px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
h1{margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.02em}
p{margin:0 0 12px;color:var(--muted)}
p strong,code{color:var(--text)}
code{font:13px ui-monospace,'SF Mono',Menlo,Consolas,monospace;overflow-wrap:anywhere}
.action{display:block;margin:24px 0 0;padding:0 16px;height:40px;line-height:40px;text-align:center;font-weight:600;text-decoration:none;color:var(--on-accent);background:var(--accent);border-radius:7px}
.action:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.note{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--line);font-size:12px}
main[data-kind="refused"] h1,main[data-kind="unavailable"] h1{color:var(--warn)}
</style>
</head>
<body>
<main data-kind="{{KIND}}">
<p class="product">{{PRODUCT}}</p>
<h1>{{TITLE}}</h1>
{{BODY}}
</main>
</body>
</html>
`;

/** Replaces each slot of the pinned text with its value, once per slot occurrence. */
function fill(
  frame: string,
  values: { PRODUCT: string; KIND: string; TITLE: string; BODY: string },
): string {
  return frame.replace(
    /\{\{(PRODUCT|KIND|TITLE|BODY)\}\}/g,
    (_, slot: keyof typeof values) => values[slot],
  );
}

describe('the pinned sign-in frame (#962-1)', () => {
  it('is the pinned text byte for byte', () => {
    expect(SIGN_IN_FRAME).toBe(PINNED);
  });

  it('keeps everything outside the four slots unchanged', () => {
    // Sentinels stand in for the slots; swapping them back must give the pinned text.
    const html = renderSignInPage(
      'PRODUCT_SENTINEL',
      'connect',
      'TITLE_SENTINEL',
      'BODY_SENTINEL',
    );
    const restored = html
      .replace('PRODUCT_SENTINEL', '{{PRODUCT}}')
      .replace('PRODUCT_SENTINEL', '{{PRODUCT}}')
      .replace('TITLE_SENTINEL', '{{TITLE}}')
      .replace('TITLE_SENTINEL', '{{TITLE}}')
      .replace('connect', '{{KIND}}')
      .replace('BODY_SENTINEL', '{{BODY}}');
    expect(restored).toBe(PINNED);
  });

  it('fills each page kind with the table wording in the same frame', () => {
    const product = SIGN_IN_PRODUCT;
    const pages = [
      renderSignInPage(
        product,
        'connect',
        `${product} MCP server`,
        `<p>This address is the MCP endpoint for ${product}. It is not a web page to use.</p><p>Add <code>https://api.example.test/mcp</code> as a custom connector in your MCP client, then sign in when the client asks.</p>`,
      ),
      renderRefusedPage(product),
      renderSignInPage(
        product,
        'unavailable',
        'Sign-in is unavailable',
        `<p>${product} cannot complete a sign-in right now. Nothing was granted.</p><p class="note">Try again in a few minutes.</p>`,
      ),
      renderSignInPage(
        product,
        'expired',
        'This sign-in expired',
        '<p>Start again from your MCP client.</p>',
      ),
    ];
    const titles = [
      `<title>Alcántara MCP server · Alcántara</title>`,
      `<title>Sign-in refused · Alcántara</title>`,
      `<title>Sign-in is unavailable · Alcántara</title>`,
      `<title>This sign-in expired · Alcántara</title>`,
    ];
    const kinds = ['connect', 'refused', 'unavailable', 'expired'];
    pages.forEach((html, i) => {
      expect(html).toContain(titles[i]);
      expect(html).toContain(`<main data-kind="${kinds[i]}">`);
      expect(html).toContain('<p class="product">Alcántara</p>');
    });
    expect(pages[1]).toBe(
      fill(PINNED, {
        PRODUCT: 'Alcántara',
        KIND: 'refused',
        TITLE: 'Sign-in refused',
        BODY: '<p>Alcántara did not start this sign-in. The redirect address is not one it accepts, or the request is incomplete.</p>',
      }),
    );
  });

  it('renders the consent page with the ruled body, form and Continue button', () => {
    const html = renderConsentPage('Alcántara', 'chatgpt.com', [
      ['redirect_uri', 'https://chatgpt.com/connector/oauth/x'],
      ['consent_nonce', 'nonce1'],
      ['consent_mac', 'mac1'],
    ]);
    expect(html).toBe(
      fill(PINNED, {
        PRODUCT: 'Alcántara',
        KIND: 'consent',
        TITLE: 'Connect chatgpt.com to Alcántara',
        BODY:
          '<p><strong>chatgpt.com</strong> is asking to use Alcántara as you.</p>' +
          '<form method="post" action="/oauth/authorize">' +
          '<input type="hidden" name="redirect_uri" value="https://chatgpt.com/connector/oauth/x">' +
          '<input type="hidden" name="consent_nonce" value="nonce1">' +
          '<input type="hidden" name="consent_mac" value="mac1">' +
          '<button class="action" type="submit" style="width:100%;border:0;font:inherit;cursor:pointer">Continue</button></form>' +
          '<p class="note">If you did not start this from a client, close this page.</p>',
      }),
    );
  });

  it('escapes a host containing "<" in the title and the body', () => {
    const host = '<b>evil</b>.example';
    const html = renderConsentPage('Alcántara', host, [
      ['redirect_uri', 'https://chatgpt.com/x'],
      ['consent_nonce', 'n'],
      ['consent_mac', 'm'],
    ]);
    expect(html).toContain(
      '<title>Connect &lt;b&gt;evil&lt;/b&gt;.example to Alcántara · Alcántara</title>',
    );
    expect(html).toContain(
      '<p><strong>&lt;b&gt;evil&lt;/b&gt;.example</strong> is asking',
    );
    expect(html).not.toContain('<b>evil</b>');
  });

  it('escapes hidden field values', () => {
    const html = renderConsentPage('Alcántara', 'chatgpt.com', [
      ['state', 'a"<script>'],
    ]);
    expect(html).toContain(
      '<input type="hidden" name="state" value="a&quot;&lt;script&gt;">',
    );
    expect(html).not.toContain('<script');
  });

  it('escapes the product and title passed to the frame', () => {
    const html = renderSignInPage('A<B', 'refused', 'T&U', '<p>body</p>');
    expect(html).toContain('<title>T&amp;U · A&lt;B</title>');
    expect(html).toContain('<p class="product">A&lt;B</p>');
  });

  it('does not let a value inject another slot', () => {
    const html = renderSignInPage(
      '{{BODY}}',
      'connect',
      '{{TITLE}}',
      '<p>real body</p>',
    );
    expect(html).toContain('<p class="product">{{BODY}}</p>');
    expect(html).toContain('<h1>{{TITLE}}</h1>');
    expect(html).toContain('<p>real body</p>');
  });

  it('has no script and no external URL in any page', () => {
    const pages = [
      renderConsentPage('Alcántara', 'claude.ai', [
        ['redirect_uri', 'https://claude.ai/api/mcp/auth_callback'],
        ['consent_nonce', 'n'],
        ['consent_mac', 'm'],
      ]),
      renderRefusedPage('Alcántara'),
    ];
    for (const html of pages) {
      expect(html).not.toContain('<script');
      // The consent form's ruled hidden fields carry the callback URL as data,
      // not as a fetched resource, so their values are excluded here.
      const markup = html.replace(/<input type="hidden"[^>]*>/g, '');
      expect(markup.match(/https?:\/\/[^\s"'<>]*/g) ?? []).toEqual([]);
      expect(markup).not.toMatch(/<link\b|<img\b|<iframe\b|@import|url\(/);
      expect(markup).not.toMatch(/\bsrc=|\bhref=/);
    }
  });

  it('htmlEscape covers the five characters', () => {
    expect(htmlEscape(`<a href='x'>&"`)).toBe(
      '&lt;a href=&#39;x&#39;&gt;&amp;&quot;',
    );
  });
});
