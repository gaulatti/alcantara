import type { IncomingHttpHeaders } from 'node:http';

/**
 * bastille#35: a browser that opens GET /mcp is sent to the frontend's
 * /connect page (the human instructions, in Alcántara's own UI). MCP
 * clients keep the protocol answer.
 */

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
