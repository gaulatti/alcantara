/**
 * The one sign-in page the MCP sign-in serves (issue #962): every HTML answer of
 * the sign-in routes is this document with four slots filled. Do not restyle it,
 * split it, or add to it; the frame test in mcp-sign-in-page.spec.ts compares it
 * with the pinned text byte for byte.
 */
export const SIGN_IN_PRODUCT = 'Alcántara';

export type SignInKind =
  | 'connect'
  | 'consent'
  | 'refused'
  | 'unavailable'
  | 'expired';

/** The pinned frame. Slots: {{PRODUCT}}, {{KIND}}, {{TITLE}}, {{BODY}}. */
export const SIGN_IN_FRAME = `<!doctype html>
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

export function htmlEscape(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] as string,
  );
}

/**
 * Fills the four slots in one pass. `product` and `title` are escaped here;
 * `body` is HTML the caller has already built with its request-derived values
 * escaped. A single pass means a value cannot inject another slot.
 */
export function renderSignInPage(
  product: string,
  kind: SignInKind,
  title: string,
  body: string,
): string {
  const values: Record<'PRODUCT' | 'KIND' | 'TITLE' | 'BODY', string> = {
    PRODUCT: htmlEscape(product),
    KIND: kind,
    TITLE: htmlEscape(title),
    BODY: body,
  };
  return SIGN_IN_FRAME.replace(
    /\{\{(PRODUCT|KIND|TITLE|BODY)\}\}/g,
    (_, slot: keyof typeof values) => values[slot],
  );
}

/**
 * The consent page (kind `consent`) for a hosted client. `hidden` are the
 * consent form's hidden fields in order; the form posts to /oauth/authorize
 * unchanged, and its single Continue button is the ruled submit. Cancel is
 * no longer on the page; the server still honours decision=cancel.
 */
export function renderConsentPage(
  product: string,
  host: string,
  hidden: ReadonlyArray<readonly [string, string]>,
): string {
  const fields = hidden
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}">`,
    )
    .join('');
  const body =
    `<p><strong>${htmlEscape(host)}</strong> is asking to use ${htmlEscape(product)} as you.</p>` +
    `<form method="post" action="/oauth/authorize">${fields}` +
    `<button class="action" type="submit" style="width:100%;border:0;font:inherit;cursor:pointer">Continue</button></form>` +
    `<p class="note">If you did not start this from a client, close this page.</p>`;
  return renderSignInPage(
    product,
    'consent',
    `Connect ${host} to ${product}`,
    body,
  );
}

/** The refusal page (kind `refused`) for a redirect address Alcántara does not accept. */
export function renderRefusedPage(product: string): string {
  return renderSignInPage(
    product,
    'refused',
    'Sign-in refused',
    `<p>${htmlEscape(product)} did not start this sign-in. The redirect address is not one it accepts, or the request is incomplete.</p>`,
  );
}
