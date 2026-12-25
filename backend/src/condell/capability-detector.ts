import {
  CONDELL_CONTRACT,
  type CapabilitiesWire,
  type CondellRole,
} from './stream-control';

/** alcantara#946-4: a detection is kept for five minutes, then the endpoint is probed again. */
export const CAPABILITY_TTL_MS = 5 * 60 * 1000;

/**
 * A probe that failed or was not answered as condell/v1 is kept for 15 seconds only. A service that restarts (an
 * Alana deploy) fails one probe; kept for five minutes, that put its streams on the legacy path, and both TV
 * channels on the slate, until the cache expired (2026-12-25, 01:53 to 01:58Z).
 */
export const CAPABILITY_FAILED_TTL_MS = 15 * 1000;

interface CachedProbe {
  expiresAt: number;
  capabilities: CapabilitiesWire | null;
}

/**
 * alcantara#946-4: probes a condell endpoint's `Capabilities` (no auth) and remembers the answer. An endpoint that
 * does not answer as `condell/v1` (a legacy Alana or Palazzo control URL, or a service that is down) is recorded
 * as no capabilities, so its roles go to the legacy path, and is probed again after 15 seconds. The clock is injected, so the five-minute refresh is
 * tested with a fake clock.
 */
export class CapabilityDetector {
  private readonly cache = new Map<string, CachedProbe>();

  constructor(
    private readonly probe: (endpoint: string) => Promise<CapabilitiesWire>,
    private readonly now: () => number,
    private readonly ttlMs: number = CAPABILITY_TTL_MS,
    private readonly failedTtlMs: number = Math.min(
      ttlMs,
      CAPABILITY_FAILED_TTL_MS,
    ),
  ) {}

  /** The endpoint's capabilities when it answers as condell/v1; null otherwise. */
  async capabilities(endpoint: string): Promise<CapabilitiesWire | null> {
    const current = this.now();
    const cached = this.cache.get(endpoint);
    if (cached && cached.expiresAt > current) return cached.capabilities;
    let capabilities: CapabilitiesWire | null = null;
    try {
      const answer = await this.probe(endpoint);
      capabilities = answer?.contract === CONDELL_CONTRACT ? answer : null;
    } catch {
      capabilities = null;
    }
    this.cache.set(endpoint, {
      expiresAt: current + (capabilities ? this.ttlMs : this.failedTtlMs),
      capabilities,
    });
    return capabilities;
  }

  /** Whether the endpoint serves the role over condell/v1. */
  async supports(endpoint: string, role: CondellRole): Promise<boolean> {
    const capabilities = await this.capabilities(endpoint);
    return capabilities !== null && (capabilities.roles ?? []).includes(role);
  }
}
