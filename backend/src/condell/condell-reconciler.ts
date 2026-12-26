import { CapabilityDetector } from './capability-detector';
import { condellStreamId } from './stream-id';
import {
  CondellError,
  type CapabilitiesWire,
  type CondellRole,
  type StreamControlClient,
  type SecretRefWire,
} from './stream-control';
import { planOrders, type ProgramChain } from './order-plan';

/**
 * alcantara#946-3: the desired-state reconciler. For each on-air program it derives the Deliver, Distribute and
 * Render orders from the program's media chain, applies them (upstream first), renews them every leaseSeconds/3,
 * raises the generation on any change and on every start, and on stop deletes them downstream-first (render,
 * distribute, deliver). A `stream-claimed` refusal blocks that role, raises a blocking alert, and is never retried
 * under another principal. The service keeps no durable state: after a restart the holds are rebuilt and the orders
 * are re-sent (condell#1: desired state).
 *
 * Roles a condell endpoint does not serve are not sent: they stay on today's path (Alana for television, Palazzo for
 * radio), which this module does not call.
 */

export interface OnAirSource {
  /** The programs on air whose chain is configured (a program with no chain is not listed). */
  list(): Promise<ProgramChain[]>;
}

/** The unattended renewal credential: the service PAT, read from Secrets Manager by the caller. */
export interface ServiceTokenSource {
  token(): Promise<string>;
}

export interface StreamClaimAlert {
  programId: string;
  streamId: string;
  role: CondellRole;
  endpoint: string;
  reason: 'stream-claimed';
  blocking: true;
  raisedAt: number;
}

export interface ReconcilerLog {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

export interface CondellReconcilerOptions {
  source: OnAirSource;
  /** The client for one endpoint (a gRPC StreamControl in production, a fake in tests). */
  endpoint: (endpoint: string) => StreamControlClient;
  detector: CapabilityDetector;
  tokens: ServiceTokenSource;
  publishRef: SecretRefWire;
  now: () => number;
  log: ReconcilerLog;
  /** The wait before a failed apply is tried again. */
  retryMs?: number;
}

export const RECONCILER_RETRY_MS = 5_000;

/** The send order of a program's orders on start, and the reverse on stop. */
const UPSTREAM_FIRST: readonly CondellRole[] = [
  'DELIVER',
  'DISTRIBUTE',
  'RENDER',
];
const DOWNSTREAM_FIRST: readonly CondellRole[] = [
  'RENDER',
  'DISTRIBUTE',
  'DELIVER',
];

interface Hold {
  fingerprint: string;
  generation: number;
  nextRenewAt: number;
  /** The endpoint each role was last applied to, for the stop that follows. */
  applied: Partial<Record<CondellRole, string>>;
  blocked: Set<CondellRole>;
}

export function renewalIntervalMs(leaseSeconds: number): number {
  return Math.floor((leaseSeconds * 1000) / 3);
}

function fingerprintOf(program: ProgramChain): string {
  return JSON.stringify({
    type: program.type,
    templateUrl: program.templateUrl,
    // alcantara#951-1: a new template version (or a template verified or unverified) re-sends the render.
    templateManifest: program.templateManifest?.entrypointUrl,
    chain: program.chain,
    slateLabels: program.slateLabels ?? {},
    standbyImageUrl: program.standbyImageUrl ?? '',
  });
}

/** A log line of safe fields only: identifiers, roles, generations and endpoints. Keys never reach this function. */
function line(fields: Record<string, string | number | undefined>): string {
  return JSON.stringify(fields);
}

function reasonOf(error: unknown): string {
  return error instanceof CondellError ? (error.reason ?? error.code) : 'error';
}

export class CondellReconciler {
  private readonly holds = new Map<string, Hold>();
  private readonly alerts: StreamClaimAlert[] = [];
  private readonly retryMs: number;

  constructor(private readonly options: CondellReconcilerOptions) {
    this.retryMs = options.retryMs ?? RECONCILER_RETRY_MS;
  }

  /** The blocking alerts raised so far, oldest first; one program's when an id is given. */
  blockingAlerts(programId?: string): readonly StreamClaimAlert[] {
    return programId === undefined
      ? [...this.alerts]
      : this.alerts.filter((alert) => alert.programId === programId);
  }

  /**
   * One pass: stops the programs that have left the air, and reconciles those that are on air and either new,
   * changed, or due for renewal.
   */
  async runDue(): Promise<void> {
    const onAir = await this.options.source.list();
    const ids = new Set(onAir.map((program) => program.programId));
    for (const programId of [...this.holds.keys()])
      if (!ids.has(programId)) await this.stop(programId);
    const now = this.options.now();
    for (const program of onAir) {
      const hold = this.holds.get(program.programId);
      if (
        !hold ||
        hold.fingerprint !== fingerprintOf(program) ||
        now >= hold.nextRenewAt
      )
        await this.reconcile(program);
    }
  }

  /** Derives, fences and applies a program's orders (a renewal when nothing changed). */
  async reconcile(program: ProgramChain): Promise<void> {
    const now = this.options.now();
    const fingerprint = fingerprintOf(program);
    const previous = this.holds.get(program.programId);
    // A change, or a start, raises the generation (fencing the old orders); a renewal keeps it.
    const hold: Hold =
      previous && previous.fingerprint === fingerprint
        ? previous
        : {
            fingerprint,
            generation: Math.max((previous?.generation ?? 0) + 1, now),
            nextRenewAt: 0,
            applied: {},
            blocked: new Set(),
          };
    this.holds.set(program.programId, hold);
    const { generation } = hold;

    const { chain } = program;
    const endpoints: Partial<Record<CondellRole, string>> = {
      DELIVER: chain.deliverUrl ?? undefined,
      DISTRIBUTE: chain.distributeUrl ?? undefined,
      RENDER: chain.renderUrl ?? undefined,
    };
    const capabilities: Partial<Record<CondellRole, CapabilitiesWire | null>> =
      {};
    for (const role of UPSTREAM_FIRST) {
      const endpoint = endpoints[role];
      if (endpoint)
        capabilities[role] = await this.options.detector.capabilities(endpoint);
    }
    const available = new Set<CondellRole>(
      UPSTREAM_FIRST.filter((role) =>
        (capabilities[role]?.roles ?? []).includes(role),
      ),
    );
    const plan = planOrders({
      program,
      generation,
      publishRef: this.options.publishRef,
      available,
      ingest: {
        DELIVER: capabilities.DELIVER?.ingest_rtmp_url,
        DISTRIBUTE: capabilities.DISTRIBUTE?.ingest_rtmp_url,
      },
    });
    const streamId = condellStreamId(program.programId);
    for (const skip of plan.skipped) {
      const legacy = skip.reason === 'legacy';
      const entry = line({
        event: 'condell.order',
        outcome: legacy ? 'legacy' : 'skipped',
        streamId,
        role: skip.role,
        generation,
        reason: skip.reason,
      });
      // A legacy role stays on today's path (expected); a skip is a chain that cannot be sent as configured.
      if (legacy) this.options.log.info(entry);
      else this.options.log.warn(entry);
    }

    let token: string;
    try {
      token = await this.options.tokens.token();
    } catch {
      this.options.log.error(
        line({
          event: 'condell.order',
          outcome: 'failed',
          streamId,
          generation,
          reason: 'token-unavailable',
        }),
      );
      hold.nextRenewAt = now + this.retryMs;
      return;
    }

    let failed = false;
    for (const role of UPSTREAM_FIRST) {
      const planned = plan.orders.find((order) => order.role === role);
      if (!planned) continue;
      if (hold.blocked.has(role)) continue;
      try {
        await this.options
          .endpoint(planned.endpoint)
          .apply(planned.order, token);
        hold.applied[role] = planned.endpoint;
        this.options.log.info(
          line({
            event: 'condell.order',
            outcome: 'applied',
            streamId,
            role,
            generation,
            endpoint: planned.endpoint,
          }),
        );
      } catch (error) {
        if (
          error instanceof CondellError &&
          error.reason === 'stream-claimed'
        ) {
          // Blocked for this program: the same principal is not retried, and no other principal is ever tried.
          hold.blocked.add(role);
          this.alerts.push({
            programId: program.programId,
            streamId,
            role,
            endpoint: planned.endpoint,
            reason: 'stream-claimed',
            blocking: true,
            raisedAt: now,
          });
          this.options.log.error(
            line({
              event: 'condell.order',
              outcome: 'stream-claimed',
              streamId,
              role,
              generation,
              endpoint: planned.endpoint,
            }),
          );
        } else {
          failed = true;
          this.options.log.warn(
            line({
              event: 'condell.order',
              outcome: 'failed',
              streamId,
              role,
              generation,
              endpoint: planned.endpoint,
              reason: reasonOf(error),
            }),
          );
        }
      }
    }

    hold.nextRenewAt = failed
      ? now + this.retryMs
      : now + renewalIntervalMs(chain.leaseSeconds);
  }

  /** Deletes a program's orders downstream-first (render, distribute, deliver); a claimed role is not touched. */
  async stop(programId: string): Promise<void> {
    const hold = this.holds.get(programId);
    if (!hold) return;
    const streamId = condellStreamId(programId);
    let token: string | null;
    try {
      token = await this.options.tokens.token();
    } catch {
      token = null;
    }
    for (const role of DOWNSTREAM_FIRST) {
      const endpoint = hold.applied[role];
      if (!endpoint || hold.blocked.has(role)) continue;
      if (token === null) {
        this.options.log.error(
          line({
            event: 'condell.stop',
            outcome: 'failed',
            streamId,
            role,
            generation: hold.generation,
            endpoint,
            reason: 'token-unavailable',
          }),
        );
        continue;
      }
      try {
        await this.options
          .endpoint(endpoint)
          .stop(streamId, hold.generation, token);
        this.options.log.info(
          line({
            event: 'condell.stop',
            outcome: 'stopped',
            streamId,
            role,
            generation: hold.generation,
            endpoint,
          }),
        );
      } catch (error) {
        this.options.log.warn(
          line({
            event: 'condell.stop',
            outcome: 'failed',
            streamId,
            role,
            generation: hold.generation,
            endpoint,
            reason: reasonOf(error),
          }),
        );
      }
    }
    this.holds.delete(programId);
  }
}
