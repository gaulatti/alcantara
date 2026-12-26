import { BadRequestException } from '@nestjs/common';

/**
 * alcantara#946-2: a program's media chain. Endpoints by role (render, distribute, deliver), external targets as
 * Secrets Manager references, and the lease in seconds. Pure: the validation and the shapes, no database and no
 * network, so the API, the MCP tools and the reconciler all read one definition.
 *
 * Only the four role subsets the issue names are valid: deliver; distribute + deliver; render + distribute + deliver;
 * render + deliver. A chain with an external target needs distribute, because targets are the outputs of distribute.
 */

export const MEDIA_CHAIN_ROLES = ['render', 'distribute', 'deliver'] as const;
export type MediaChainRole = (typeof MEDIA_CHAIN_ROLES)[number];

export const MEDIA_CHAIN_SUBSETS: ReadonlyArray<ReadonlyArray<MediaChainRole>> =
  [
    ['deliver'],
    ['distribute', 'deliver'],
    ['render', 'distribute', 'deliver'],
    ['render', 'deliver'],
  ];

export const MEDIA_CHAIN_LEASE_DEFAULT = 90;
export const MEDIA_CHAIN_LEASE_MIN = 30;
export const MEDIA_CHAIN_LEASE_MAX = 3600;
export const MEDIA_CHAIN_MAX_OUTPUTS = 20;

const URL_MAX = 2048;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_MAX = 512;
const FIELD_MAX = 128;

export type RenderService = 'alana' | 'palazzo';

export interface ExternalTargetKeyRef {
  secretId: string;
  field: string;
}

export interface ExternalTarget {
  id: string;
  /** An RTMP(S) or SRT address without its key; the key is the keyRef. */
  url: string;
  keyRef: ExternalTargetKeyRef;
  /**
   * How many times the operator asked for this output to be reconnected. Each one changes the target id Croccante
   * sees (order-plan.ts), which makes Croccante close this output and open it again; the others are untouched.
   */
  reconnects?: number;
}

/** The id an external target has on the wire: its own, plus the reconnect count once it has been reconnected. */
export function wireTargetId(target: ExternalTarget): string {
  return target.reconnects ? `${target.id}.r${target.reconnects}` : target.id;
}

export interface MediaChainConfig {
  renderService: RenderService | null;
  renderUrl: string | null;
  distributeUrl: string | null;
  deliverUrl: string | null;
  externalTargets: ExternalTarget[];
  leaseSeconds: number;
}

const FIELDS = [
  'renderService',
  'renderUrl',
  'distributeUrl',
  'deliverUrl',
  'externalTargets',
  'leaseSeconds',
] as const;

/** The chain a program has when it is configured with nothing: no roles, the default lease. */
export const EMPTY_MEDIA_CHAIN: MediaChainConfig = {
  renderService: null,
  renderUrl: null,
  distributeUrl: null,
  deliverUrl: null,
  externalTargets: [],
  leaseSeconds: MEDIA_CHAIN_LEASE_DEFAULT,
};

function refuse(message: string): never {
  throw new BadRequestException(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** An absolute http(s) URL with no credentials and no query, so a signed or keyed link cannot be stored. */
function endpointUrl(value: unknown, field: string): string {
  if (typeof value !== 'string')
    refuse(`${field} must be an absolute http(s) URL or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > URL_MAX)
    refuse(`${field} must be 1 to ${URL_MAX} characters`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return refuse(`${field} must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    refuse(`${field} must be an absolute http(s) URL`);
  if (parsed.username || parsed.password)
    refuse(`${field} must not carry credentials`);
  if (parsed.search || parsed.hash) refuse(`${field} must not carry a query`);
  return trimmed;
}

/** An output address without its key: RTMP(S) or SRT, no credentials, no query. */
function outputUrl(value: unknown, field: string): string {
  if (typeof value !== 'string')
    refuse(`${field} must be an rtmp, rtmps or srt address`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > URL_MAX)
    refuse(`${field} must be 1 to ${URL_MAX} characters`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return refuse(`${field} must be an rtmp, rtmps or srt address`);
  }
  if (!['rtmp:', 'rtmps:', 'srt:'].includes(parsed.protocol))
    refuse(`${field} must be an rtmp, rtmps or srt address`);
  if (parsed.username || parsed.password)
    refuse(`${field} must not carry credentials`);
  if (parsed.search || parsed.hash) refuse(`${field} must not carry a query`);
  return trimmed;
}

function keyRef(value: unknown, field: string): ExternalTargetKeyRef {
  if (!isObject(value)) refuse(`${field} must be {secretId, field}`);
  const extra = Object.keys(value).filter(
    (key) => key !== 'secretId' && key !== 'field',
  );
  if (extra.length > 0)
    refuse(`${field} takes only secretId and field; an inline key is refused`);
  const { secretId, field: secretField } = value;
  if (
    typeof secretId !== 'string' ||
    secretId.trim().length === 0 ||
    secretId.length > SECRET_MAX
  )
    refuse(`${field}.secretId must be 1 to ${SECRET_MAX} characters`);
  if (
    typeof secretField !== 'string' ||
    secretField.trim().length === 0 ||
    secretField.length > FIELD_MAX
  )
    refuse(`${field}.field must be 1 to ${FIELD_MAX} characters`);
  return { secretId: secretId.trim(), field: secretField.trim() };
}

function externalTargets(value: unknown): ExternalTarget[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) refuse('externalTargets must be an array');
  if (value.length > MEDIA_CHAIN_MAX_OUTPUTS)
    refuse(`externalTargets takes at most ${MEDIA_CHAIN_MAX_OUTPUTS} entries`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const field = `externalTargets[${index}]`;
    if (!isObject(entry)) refuse(`${field} must be an object`);
    const extra = Object.keys(entry).filter(
      (key) =>
        key !== 'id' &&
        key !== 'url' &&
        key !== 'keyRef' &&
        key !== 'reconnects',
    );
    const reconnects = entry.reconnects ?? 0;
    if (
      typeof reconnects !== 'number' ||
      !Number.isInteger(reconnects) ||
      reconnects < 0 ||
      reconnects > 9999
    )
      refuse(`${field}.reconnects must be a whole number from 0 to 9999`);
    if (extra.length > 0)
      refuse(
        `${field} takes only id, url and keyRef; an inline key is refused`,
      );
    if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id))
      refuse(`${field}.id must match ${ID_PATTERN.source}`);
    if (seen.has(entry.id)) refuse(`${field}.id repeats ${entry.id}`);
    seen.add(entry.id);
    return {
      id: entry.id,
      url: outputUrl(entry.url, `${field}.url`),
      keyRef: keyRef(entry.keyRef, `${field}.keyRef`),
      ...(reconnects > 0 ? { reconnects } : {}),
    };
  });
}

function leaseSeconds(value: unknown): number {
  if (value === undefined || value === null) return MEDIA_CHAIN_LEASE_DEFAULT;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MEDIA_CHAIN_LEASE_MIN ||
    value > MEDIA_CHAIN_LEASE_MAX
  )
    refuse(
      `leaseSeconds must be an integer from ${MEDIA_CHAIN_LEASE_MIN} to ${MEDIA_CHAIN_LEASE_MAX}`,
    );
  return value;
}

/** The roles a chain configures, in render, distribute, deliver order. */
export function configuredRoles(
  chain: Pick<MediaChainConfig, 'renderUrl' | 'distributeUrl' | 'deliverUrl'>,
): MediaChainRole[] {
  const roles: MediaChainRole[] = [];
  if (chain.renderUrl) roles.push('render');
  if (chain.distributeUrl) roles.push('distribute');
  if (chain.deliverUrl) roles.push('deliver');
  return roles;
}

/**
 * Validates a whole media chain (a PUT replaces the chain, so an absent role is an unset role). Throws a
 * BadRequestException naming the first refusal; a valid chain is returned in its canonical shape.
 */
export function parseMediaChainInput(input: unknown): MediaChainConfig {
  if (!isObject(input)) refuse('mediaChain must be an object');
  const unknown = Object.keys(input).filter(
    (key) => !(FIELDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) refuse(`unknown mediaChain field: ${unknown[0]}`);

  const renderService = input.renderService ?? null;
  if (
    renderService !== null &&
    renderService !== 'alana' &&
    renderService !== 'palazzo'
  )
    refuse('renderService must be alana, palazzo or null');

  const chain: MediaChainConfig = {
    renderService,
    renderUrl:
      input.renderUrl === null || input.renderUrl === undefined
        ? null
        : endpointUrl(input.renderUrl, 'renderUrl'),
    distributeUrl:
      input.distributeUrl === null || input.distributeUrl === undefined
        ? null
        : endpointUrl(input.distributeUrl, 'distributeUrl'),
    deliverUrl:
      input.deliverUrl === null || input.deliverUrl === undefined
        ? null
        : endpointUrl(input.deliverUrl, 'deliverUrl'),
    externalTargets: externalTargets(input.externalTargets),
    leaseSeconds: leaseSeconds(input.leaseSeconds),
  };

  if (chain.renderUrl !== null && chain.renderService === null)
    refuse('renderService is required with renderUrl');
  if (chain.renderUrl === null && chain.renderService !== null)
    refuse('renderUrl is required with renderService');

  const roles = configuredRoles(chain).join(' + ');
  const allowed = MEDIA_CHAIN_SUBSETS.some(
    (subset) => subset.join(' + ') === roles,
  );
  if (!allowed)
    refuse(
      `role subset ${roles || '(none)'} is not allowed; use deliver, distribute + deliver, render + distribute + deliver, or render + deliver`,
    );
  if (chain.externalTargets.length > 0 && chain.distributeUrl === null)
    refuse('externalTargets need distribute, the role that outputs to them');
  return chain;
}

/** The chain as stored (JSON targets) read back into its canonical shape. */
export function mediaChainFromRow(row: {
  renderService: string | null;
  renderUrl: string | null;
  distributeUrl: string | null;
  deliverUrl: string | null;
  externalTargets: unknown;
  leaseSeconds: number;
}): MediaChainConfig {
  return {
    renderService: (row.renderService as RenderService | null) ?? null,
    renderUrl: row.renderUrl,
    distributeUrl: row.distributeUrl,
    deliverUrl: row.deliverUrl,
    externalTargets: (Array.isArray(row.externalTargets)
      ? row.externalTargets
      : []) as ExternalTarget[],
    leaseSeconds: row.leaseSeconds,
  };
}
