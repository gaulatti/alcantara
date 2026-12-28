import { wireTargetId, type MediaChainConfig } from '../program/media-chain';
import { MCP_PUBLIC_ORIGIN } from '../mcp/mcp.constants';
import { condellStreamId } from './stream-id';
import {
  RECORDING_LABEL,
  type CondellRole,
  type OrderWire,
  type SecretRefWire,
  type TargetWire,
} from './stream-control';

/**
 * alcantara#946-3: derives the Deliver, Distribute and Render orders of one program from its media chain. Pure: the
 * caller supplies the generation, the roles its endpoints serve over condell (the rest stay on the legacy path), the
 * ingest addresses those endpoints report, and the publish credential reference.
 *
 * A hop is sent only when the hop it feeds is sent too: a render is not sent into a distribute ingest that has no
 * distribute order behind it. Outputs (condell#1 targets) are the next hop's ingest, carrying the publish-only
 * credential as a SecretRef, plus the external targets (distribute only), each with its own SecretRef. An apply
 * credential never appears in a target.
 */

/** The render size and bitrates of an order; the contract names the fields, the values are this module's. */

/** Alcántara's public program page, the web source of a television render. */
export const PROGRAM_PAGE_ORIGIN = 'https://alcantara.gaulatti.com';

export function programPageUrl(programId: string): string {
  return `${PROGRAM_PAGE_ORIGIN}/program/${encodeURIComponent(programId)}`;
}

/**
 * A verified template manifest, reduced to the fields a render needs (the console's resolveProgramOutputUrl rule).
 * Set only when the show's template is verified; a manifest that is not well formed is never mapped to this.
 */
export interface TemplateRenderManifest {
  entrypointUrl: string;
  control: {
    runtimeParameters: { programId: string; apiBaseUrl: string };
  };
}

/**
 * The web source of a television render (alcantara#951-1): the show's template page when it has a verified manifest,
 * with the program id and the API base under the manifest's declared parameter names; otherwise Alcántara's program
 * page, which shows the program's template.
 */
export function renderPageUrl(program: ProgramChain): string {
  const manifest = program.templateManifest;
  if (!manifest) return programPageUrl(program.programId);
  const url = new URL(manifest.entrypointUrl);
  const { programId, apiBaseUrl } = manifest.control.runtimeParameters;
  url.searchParams.set(programId, program.programId);
  url.searchParams.set(apiBaseUrl, MCP_PUBLIC_ORIGIN);
  return url.toString();
}

export const RENDER_PROFILE = {
  width: 1920,
  height: 1080,
  fps: 30,
  video_kbps: 6000,
  audio_kbps: 192,
} as const;

export const COPACABANA_TARGET_ID = 'copacabana';
export const CROCCANTE_TARGET_ID = 'croccante';

export interface ProgramChain {
  programId: string;
  type: 'tv' | 'radio' | 'both';
  /** The visual template's JSON manifest URL (the console's template link; not a web source). */
  templateUrl: string | null;
  /** The show's verified template manifest, or null when it has none or it was never verified (alcantara#951-1). */
  templateManifest: TemplateRenderManifest | null;
  chain: MediaChainConfig;
  /** The no-source slate's labels for Croccante (src/program/slate.ts); only what the program set. */
  slateLabels?: Record<string, string>;
  /** The standby image for Copacabana (the slate's image); empty or absent: Copacabana's bars. */
  standbyImageUrl?: string;
  /**
   * croccante#68: the recording the program wants, sent to Croccante as the Distribute order's `recording.id` label.
   * Null or absent: no recording. It is not part of the chain: changing it re-sends the Distribute order only.
   */
  recordingId?: string | null;
}

/** The Distribute order's labels: the slate's, and `recording.id` while a recording is wanted. */
function distributeLabels(program: ProgramChain): Record<string, string> {
  return {
    ...(program.slateLabels ?? {}),
    ...(program.recordingId ? { [RECORDING_LABEL]: program.recordingId } : {}),
  };
}

export interface PlanInput {
  program: ProgramChain;
  generation: number;
  /** The publish-only credential, referenced by Secrets Manager secret id and field. */
  publishRef: SecretRefWire;
  /** The roles whose endpoint answers condell/v1 with that role. Any other configured role is legacy. */
  available: ReadonlySet<CondellRole>;
  /** The RTMP ingest of each configured hop: `DELIVER` (Copacabana) and `DISTRIBUTE` (Croccante). */
  ingest: Partial<Record<'DELIVER' | 'DISTRIBUTE', string>>;
}

export interface PlannedOrder {
  role: CondellRole;
  /** The endpoint (a service URL) the order is sent to. */
  endpoint: string;
  order: OrderWire;
}

export interface SkippedOrder {
  role: CondellRole;
  /** `legacy`: the endpoint does not serve condell for the role; the others say why an order is not derived. */
  reason: 'legacy' | 'no-template' | 'no-ingest-url';
}

export interface OrderPlan {
  orders: PlannedOrder[];
  skipped: SkippedOrder[];
}

function secretRef(ref: SecretRefWire): SecretRefWire {
  return {
    provider: 'aws-secretsmanager',
    secret_id: ref.secret_id,
    field: ref.field,
  };
}

/** The orders of a chain, upstream first (deliver, distribute, render); a role the chain does not configure has none. */
export function planOrders(input: PlanInput): OrderPlan {
  const { program, generation, publishRef, available, ingest } = input;
  const { chain } = program;
  const streamId = condellStreamId(program.programId);
  const leaseSeconds = chain.leaseSeconds;
  const orders: PlannedOrder[] = [];
  const skipped: SkippedOrder[] = [];

  // Deliver: the sink. Planned when its endpoint serves condell.
  let deliverSent = false;
  if (chain.deliverUrl) {
    if (!available.has('DELIVER')) {
      skipped.push({ role: 'DELIVER', reason: 'legacy' });
    } else {
      deliverSent = true;
      const kind = program.type === 'radio' ? 'RADIO' : 'TV';
      orders.push({
        role: 'DELIVER',
        endpoint: chain.deliverUrl,
        order: {
          stream_id: streamId,
          role: 'DELIVER',
          generation,
          lease_seconds: leaseSeconds,
          deliver: { kind, hls: kind === 'TV', icecast_aac: kind === 'RADIO' },
          ...(kind === 'TV' && program.standbyImageUrl
            ? { fallback: { url: program.standbyImageUrl } }
            : {}),
        },
      });
    }
  }

  // Distribute: outputs to the copacabana target (when deliver is configured) and the external targets.
  let distributeSent = false;
  if (chain.distributeUrl) {
    const copacabanaIngest = ingest.DELIVER;
    const labels = distributeLabels(program);
    if (!available.has('DISTRIBUTE')) {
      skipped.push({ role: 'DISTRIBUTE', reason: 'legacy' });
    } else if (chain.deliverUrl && (!deliverSent || !copacabanaIngest)) {
      // Its first output is the copacabana target: without deliver sent, there is nowhere to hand the stream.
      skipped.push({ role: 'DISTRIBUTE', reason: 'no-ingest-url' });
    } else {
      distributeSent = true;
      const outputs: TargetWire[] = [];
      if (chain.deliverUrl && copacabanaIngest)
        outputs.push({
          id: COPACABANA_TARGET_ID,
          url: copacabanaIngest,
          key_ref: secretRef(publishRef),
        });
      for (const target of chain.externalTargets)
        outputs.push({
          id: wireTargetId(target),
          url: target.url,
          key_ref: {
            provider: 'aws-secretsmanager',
            secret_id: target.keyRef.secretId,
            field: target.keyRef.field,
          },
        });
      orders.push({
        role: 'DISTRIBUTE',
        endpoint: chain.distributeUrl,
        order: {
          stream_id: streamId,
          role: 'DISTRIBUTE',
          generation,
          lease_seconds: leaseSeconds,
          distribute: {},
          outputs,
          ...(Object.keys(labels).length > 0 ? { labels } : {}),
        },
      });
    }
  }

  // Render: outputs to the distribute ingest when distribute is configured, otherwise to the copacabana target.
  if (chain.renderUrl && chain.renderService) {
    let source: OrderWire['render'] | null = null;
    if (chain.renderService === 'palazzo') {
      source = {
        radio_automation: { ref: program.programId },
        ...RENDER_PROFILE,
      };
    } else if (program.type !== 'radio') {
      // The web source is the show's template page when it has a verified manifest, else Alcántara's program
      // page (which shows the program's template: owner ruling 2026-12-22). templateUrl is the manifest's JSON
      // URL, never a page to render (alcantara#951-1).
      source = { web: { url: renderPageUrl(program) }, ...RENDER_PROFILE };
    }
    const nextHop = chain.distributeUrl
      ? distributeSent
        ? { id: CROCCANTE_TARGET_ID, url: ingest.DISTRIBUTE }
        : undefined
      : deliverSent
        ? { id: COPACABANA_TARGET_ID, url: ingest.DELIVER }
        : undefined;
    if (!available.has('RENDER'))
      skipped.push({ role: 'RENDER', reason: 'legacy' });
    else if (!source) skipped.push({ role: 'RENDER', reason: 'no-template' });
    else if (!nextHop?.url)
      skipped.push({ role: 'RENDER', reason: 'no-ingest-url' });
    else
      orders.push({
        role: 'RENDER',
        endpoint: chain.renderUrl,
        order: {
          stream_id: streamId,
          role: 'RENDER',
          generation,
          lease_seconds: leaseSeconds,
          render: source,
          outputs: [
            {
              id: nextHop.id,
              url: nextHop.url,
              key_ref: secretRef(publishRef),
            },
          ],
        },
      });
  }

  return { orders, skipped };
}
