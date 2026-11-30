import type { IncomingHttpHeaders } from 'node:http';

/**
 * bastille#35: the human instructions page a browser gets at GET /mcp.
 * Public, static apart from the capability list (generated from the
 * registry), inline CSS, no external requests, no user data.
 */

export interface PageCapability {
  name: string;
  title: string;
  description: string;
  tier: string;
}

/**
 * True only for a browser: no MCP session header, and an Accept header that
 * prefers text/html over JSON and event streams. Anything else keeps the
 * protocol answer it gets today.
 */
export function wantsInstructionsPage(headers: IncomingHttpHeaders): boolean {
  if (headers['mcp-session-id'] !== undefined) return false;
  const accept = String(headers.accept ?? '').toLowerCase();
  if (!accept) return false;
  const quality = (type: string): number => {
    let best = -1;
    for (const part of accept.split(',')) {
      const [range, ...params] = part.trim().split(';');
      const r = range.trim();
      const matches =
        r === type ||
        r === '*/*' ||
        (r.endsWith('/*') && type.startsWith(r.slice(0, -1)));
      if (!matches) continue;
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const value = q ? Number(q.slice(2)) : 1;
      // An exact range outranks a wildcard at the same quality.
      const score =
        (Number.isFinite(value) ? value : 0) + (r === type ? 0.0001 : 0);
      if (score > best) best = score;
    }
    return best;
  };
  const html = quality('text/html');
  if (html <= 0 || !/(^|[\s,])text\/html/.test(accept)) return false;
  return (
    html > quality('application/json') && html > quality('text/event-stream')
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const TIERS: { tier: string; heading: string }[] = [
  { tier: 'R', heading: 'Read' },
  { tier: 'W', heading: 'Write' },
  { tier: 'A', heading: 'On-air and access actions (dry run first)' },
  { tier: 'D', heading: 'Destructive actions (dry run first)' },
];

export function renderInstructionsPage(
  mcpUrl: string,
  capabilities: readonly PageCapability[],
): string {
  const url = escapeHtml(mcpUrl);
  const known = new Set(TIERS.map((t) => t.tier));
  const groups = [...TIERS, { tier: '', heading: 'Other' }]
    .map(({ tier, heading }) => {
      const items = capabilities.filter((c) =>
        tier ? c.tier === tier : !known.has(c.tier),
      );
      if (!items.length) return '';
      const rows = items
        .map(
          (c) =>
            `<li><code>${escapeHtml(c.name)}</code> &mdash; ${escapeHtml(c.description || c.title)}</li>`,
        )
        .join('\n');
      return `<h3>${escapeHtml(heading)} (${items.length})</h3>\n<ul>\n${rows}\n</ul>`;
    })
    .filter(Boolean)
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Alcántara MCP</title>
<style>
:root { color-scheme: light dark; --bg: #f6f5f1; --fg: #1d1c1a; --muted: #5d5a54; --rule: #d8d4ca; --code: #ebe8df; }
@media (prefers-color-scheme: dark) { :root { --bg: #161513; --fg: #f1efe9; --muted: #aaa59a; --rule: #3a3833; --code: #25231f; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 44rem; margin: 0 auto; padding: 1.25rem 1rem 3rem; }
h1 { font-size: 1.6rem; margin: .2rem 0 .4rem; }
h2 { font-size: 1.1rem; margin: 2rem 0 .5rem; border-top: 1px solid var(--rule); padding-top: 1rem; }
h3 { font-size: 1rem; margin: 1.2rem 0 .3rem; }
p, li { overflow-wrap: anywhere; }
.muted { color: var(--muted); }
code, .url { font: 14px/1.4 ui-monospace, Menlo, monospace; background: var(--code); padding: .1rem .35rem; border-radius: 4px; }
.url { display: block; padding: .6rem .7rem; margin: .6rem 0; user-select: all; overflow-wrap: anywhere; }
button { font: inherit; padding: .35rem .8rem; border: 1px solid var(--rule); border-radius: 4px; background: var(--code); color: var(--fg); cursor: pointer; }
ul { padding-left: 1.2rem; }
</style>
</head>
<body>
<main>
<h1>Alcántara MCP</h1>
<p>Alcántara runs the radio and TV playout. This address is its Model Context Protocol endpoint: AI clients connect here to read the rundown, the queue and what is on air, and to run the actions your account is granted.</p>
<p>MCP URL</p>
<code class="url" id="mcp-url">${url}</code>
<p><button type="button" onclick="navigator.clipboard&amp;&amp;navigator.clipboard.writeText(document.getElementById('mcp-url').textContent).then(()=>{this.textContent='Copied'})">Copy</button> <span class="muted">or select the address above.</span></p>

<h2>Connect it</h2>
<ul>
<li><strong>ChatGPT (plugin):</strong> add it as a custom connector or plugin. Steps: <a href="https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt">OpenAI connected apps help</a>.</li>
<li><strong>Claude (claude.ai and desktop):</strong> add a custom connector with this URL. Steps: <a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp">Anthropic custom connectors guide</a>.</li>
<li><strong>Claude Code:</strong> <code>claude mcp add --transport http alcantara ${url}</code>. Steps: <a href="https://code.claude.com/docs/en/mcp">Claude Code MCP docs</a>.</li>
<li><strong>Codex:</strong> add a streamable HTTP MCP server with this URL. Steps: <a href="https://github.com/openai/codex/blob/main/docs/config.md">Codex configuration docs</a>.</li>
<li><strong>Cursor:</strong> add an MCP server with this URL. Steps: <a href="https://cursor.com/docs/mcp">Cursor MCP docs</a>.</li>
</ul>
<p class="muted">Each provider's current steps are in its own documentation linked above; the menu names change there, not here.</p>

<h2>What sign-in looks like</h2>
<p>The first connection opens the Gaulatti sign-in. Web clients then show a consent page: &ldquo;&lt;app&gt; at &lt;host&gt; wants to use Alcántara as you.&rdquo; Approve only the client you started.</p>

<h2>What it can do</h2>
<p>These are the capabilities Alcántara offers; what you can call depends on your account. Clients see <code>whoami</code>, <code>list_capabilities</code> and <code>call_capability</code>, and run everything below through them. Text people entered is treated as data.</p>
${groups}

<h2>Troubleshooting</h2>
<ul>
<li><strong>&ldquo;redirect_mismatch&rdquo; or &ldquo;Sign-in refused&rdquo;:</strong> the client's sign-in callback is not one Alcántara accepts. Accepted: loopback callbacks (Claude Code, Codex, other local clients) and https callbacks on chatgpt.com, claude.ai, claude.com and www.cursor.com. See <a href="https://github.com/gaulatti/bastille/issues/34">bastille#34</a>.</li>
<li><strong>Connected but no tools:</strong> your account holds no Alcántara permissions. Ask the owner for access.</li>
</ul>
</main>
</body>
</html>
`;
}
