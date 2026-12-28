import { CapabilityDetector } from './capability-detector';
import { condellStreamId } from './stream-id';
import {
  CondellError,
  type CapabilitiesWire,
  type CondellRole,
  type StreamControlClient,
  type StreamStatusWire,
  type SecretRefWire,
} from './stream-control';
import { planOrders, type ProgramChain } from './order-plan';

/**
 * alcantara#946-3: the desired-state reconciler. For each on-air program it derives the Deliver, Distribute and
 * Render orders from the program's media chain, applies them (upstream first), renews them every leaseSeconds/3 (ten seconds apart at most),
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
  /** croccante#68: called when a program leaves the air, so its wanted recording is forgotten. */
  recordingEnded?: (programId: string) => Promise<void>;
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
  /**
   * croccante#68: the Distribute order's own generation once the recording label has changed. A label change is sent
   * to Distribute alone, and a changed order needs a higher generation; the other roles keep `generation`, so they
   * are sent nothing new.
   */
  distributeGeneration?: number;
  /** The recording label of the last Distribute order sent (null: none); undefined before the first one. */
  sentRecording?: string | null;
  /** The recording label of the last Distribute order the service accepted; undefined before the first one. */
  recording?: string | null;
  nextRenewAt: number;
  /** The endpoint each role was last applied to, for the stop that follows. */
  applied: Partial<Record<CondellRole, string>>;
  blocked: Set<CondellRole>;
  /** What each service answered to the last order sent to it. */
  observed: Partial<Record<CondellRole, ChainRoleState>>;
}

/**
 * One role of a program's chain as its service last reported it: the answer to the last order (a start, a change
 * or a renewal), so it is at most one renewal old. `error` is set when that order was refused or did not arrive;
 * `state` and the outputs are then absent.
 */
export interface ChainRoleState {
  role: CondellRole;
  endpoint: string;
  generation: number;
  observedAt: string;
  state: string | null;
  inputConnected: boolean | null;
  outputs: { id: string; state: string; lastError: string | null }[];
  error: string | null;
}

/** The safe fields of a service's status; a holder id, a lease and a publish address are not carried. */
function observedState(
  role: CondellRole,
  endpoint: string,
  generation: number,
  at: number,
  status: StreamStatusWire | null | undefined,
  error: string | null,
): ChainRoleState {
  return {
    role,
    endpoint,
    generation,
    observedAt: new Date(at).toISOString(),
    state: typeof status?.state === 'string' ? status.state : null,
    inputConnected:
      typeof status?.input_connected === 'boolean'
        ? status.input_connected
        : null,
    outputs: (Array.isArray(status?.outputs) ? status.outputs : []).map(
      (output) => ({
        id: String(output.id),
        state: String(output.state),
        lastError: output.last_error ? String(output.last_error) : null,
      }),
    ),
    error,
  };
}

/** The longest an order waits for its renewal, whatever its lease. */
export const RENEWAL_CEILING_MS = 10_000;

/**
 * How often an order is renewed: a third of its lease, and never more than ten seconds apart.
 *
 * The ceiling is for a promotion. A service's new copy starts with no orders and learns them from the next
 * renewal, so that wait is time off the air: on 2026-12-27 Croccante's new copy waited 8 s for modoitaliano.tv
 * and 38 s for fifthbell with a 90 s lease renewed every 30 s. The lease itself stays long, so a short Alcántara
 * outage still ends no stream.
 */
export function renewalIntervalMs(leaseSeconds: number): number {
  return Math.min(RENEWAL_CEILING_MS, Math.floor((leaseSeconds * 1000) / 3));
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

/** The generation a role's order carries: Distribute's own once its recording label has changed. */
function generationOf(hold: Hold, role: CondellRole): number {
  return role === 'DISTRIBUTE'
    ? (hold.distributeGeneration ?? hold.generation)
    : hold.generation;
}

export class CondellReconciler {
  private readonly holds = new Map<string, Hold>();
  private readonly alerts: StreamClaimAlert[] = [];
  private readonly retryMs: number;
  private pass: Promise<void> = Promise.resolve();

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
   * A program's chain as its services last reported it, in signal order (render, distribute, deliver). Null when
   * this process holds no orders for the program: it is not on air, or the reconciler is off.
   */
  chainState(programId: string): ChainRoleState[] | null {
    const hold = this.holds.get(programId);
    if (!hold) return null;
    return DOWNSTREAM_FIRST.flatMap((role) => hold.observed[role] ?? []);
  }

  /**
   * croccante#68: the recording label the program's Distribute order carries, as its service last accepted it
   * (null: none). Undefined when this process holds no accepted Distribute order for the program.
   */
  appliedRecording(programId: string): string | null | undefined {
    return this.holds.get(programId)?.recording;
  }

  /**
   * One pass: stops the programs that have left the air, and reconciles those that are on air and either new,
   * changed, due for renewal, or whose wanted recording is not the one Distribute last accepted. Passes run one
   * after another: the scheduler's and one asked for by a recording start or stop never overlap.
   */
  runDue(): Promise<void> {
    const next = this.pass.then(() => this.runPass());
    this.pass = next.catch(() => undefined);
    return next;
  }

  private async runPass(): Promise<void> {
    const onAir = await this.options.source.list();
    const ids = new Set(onAir.map((program) => program.programId));
    for (const programId of [...this.holds.keys()])
      if (!ids.has(programId)) {
        await this.stop(programId);
        await this.recordingEnded(programId);
      }
    const now = this.options.now();
    for (const program of onAir) {
      const hold = this.holds.get(program.programId);
      if (
        !hold ||
        hold.fingerprint !== fingerprintOf(program) ||
        now >= hold.nextRenewAt ||
        (hold.applied.DISTRIBUTE !== undefined &&
          !hold.blocked.has('DISTRIBUTE') &&
          hold.recording !== (program.recordingId ?? null))
      )
        await this.reconcile(program);
    }
  }

  /** A program that left the air has no recording left to want: its stream is stopped, which closes the recording. */
  private async recordingEnded(programId: string): Promise<void> {
    try {
      await this.options.recordingEnded?.(programId);
    } catch {
      this.options.log.warn(
        line({
          event: 'condell.recording',
          outcome: 'clear-failed',
          streamId: condellStreamId(programId),
        }),
      );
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
            generation: Math.max(
              Math.max(
                previous?.generation ?? 0,
                previous?.distributeGeneration ?? 0,
              ) + 1,
              now,
            ),
            nextRenewAt: 0,
            applied: {},
            blocked: new Set(),
            observed: {},
          };
    this.holds.set(program.programId, hold);
    // croccante#68: a changed recording label is a changed Distribute order, so Distribute alone gets a higher
    // generation. Until the next renewal is due, it is also the only order sent: render and deliver are not touched.
    const wantedRecording = program.recordingId ?? null;
    const labelChanged =
      hold.sentRecording !== undefined &&
      hold.sentRecording !== wantedRecording;
    if (labelChanged)
      hold.distributeGeneration = Math.max(
        generationOf(hold, 'DISTRIBUTE') + 1,
        now,
      );
    const labelOnly =
      hold === previous &&
      now < hold.nextRenewAt &&
      hold.recording !== undefined &&
      hold.recording !== wantedRecording;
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
    for (const planned of plan.orders)
      planned.order.generation = generationOf(hold, planned.role);
    const streamId = condellStreamId(program.programId);
    for (const skip of labelOnly ? [] : plan.skipped) {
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
      if (!labelOnly) hold.nextRenewAt = now + this.retryMs;
      return;
    }

    let failed = false;
    const roles: readonly CondellRole[] = labelOnly
      ? ['DISTRIBUTE']
      : UPSTREAM_FIRST;
    for (const role of roles) {
      const planned = plan.orders.find((order) => order.role === role);
      if (!planned) continue;
      if (hold.blocked.has(role)) continue;
      const generation = generationOf(hold, role);
      if (role === 'DISTRIBUTE') hold.sentRecording = wantedRecording;
      try {
        const status = await this.options
          .endpoint(planned.endpoint)
          .apply(planned.order, token);
        hold.applied[role] = planned.endpoint;
        if (role === 'DISTRIBUTE') hold.recording = wantedRecording;
        hold.observed[role] = observedState(
          role,
          planned.endpoint,
          generation,
          now,
          status,
          null,
        );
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
        hold.observed[role] = observedState(
          role,
          planned.endpoint,
          generation,
          now,
          null,
          reasonOf(error),
        );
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

    // A label-only pass leaves the renewal clock alone; a label that was not accepted is sent again on the next pass.
    if (labelOnly) return;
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
            generation: generationOf(hold, role),
            endpoint,
            reason: 'token-unavailable',
          }),
        );
        continue;
      }
      try {
        await this.options
          .endpoint(endpoint)
          .stop(streamId, generationOf(hold, role), token);
        this.options.log.info(
          line({
            event: 'condell.stop',
            outcome: 'stopped',
            streamId,
            role,
            generation: generationOf(hold, role),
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
            generation: generationOf(hold, role),
            endpoint,
            reason: reasonOf(error),
          }),
        );
      }
    }
    this.holds.delete(programId);
  }
}
