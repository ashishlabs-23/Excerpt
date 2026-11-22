/**
 * CircuitBreaker.ts — Enterprise Circuit Breaker Pattern Implementation.
 *
 * Implements the classic Closed → Open → Half-Open state machine to protect
 * downstream services (Supabase, Backblaze, Transcription) from cascading failures.
 *
 * States:
 *   CLOSED   — Normal operation. Failures increment counter.
 *   OPEN     — Calls rejected immediately (fast-fail). After cooldown, transitions to HALF_OPEN.
 *   HALF_OPEN — One probe call allowed. Success → CLOSED, failure → OPEN.
 *
 * Usage:
 *   const cb = new CircuitBreaker('transcription', { failureThreshold: 5, cooldownMs: 30_000 });
 *   const result = await cb.execute(() => transcriptionService.transcribe(url));
 */

import { EventEmitter } from 'events';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  /** Number of consecutive failures before opening the circuit. Default: 5 */
  failureThreshold?: number;
  /** Number of consecutive successes in HALF_OPEN to close the circuit. Default: 2 */
  successThreshold?: number;
  /** Milliseconds to wait in OPEN state before attempting HALF_OPEN probe. Default: 30_000 */
  cooldownMs?: number;
  /** Optional timeout per call. If the wrapped function takes longer, it counts as a failure. */
  timeoutMs?: number;
  /** Called on state transitions. */
  onStateChange?: (from: CircuitState, to: CircuitState, name: string) => void;
}

export class CircuitBreakerOpenError extends Error {
  constructor(name: string, cooldownRemainingMs: number) {
    super(
      `Circuit '${name}' is OPEN. Fast-failing. Cooldown remaining: ${Math.ceil(cooldownRemainingMs / 1000)}s.`
    );
    this.name = 'CircuitBreakerOpenError';
  }
}

export interface CircuitBreakerMetrics {
  state: CircuitState;
  failureCount: number;
  successCount: number;
  totalCalls: number;
  totalFailures: number;
  totalSuccesses: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  openedAt: number | null;
  cooldownMs: number;
}

export class CircuitBreaker extends EventEmitter {
  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private successCount = 0;
  private openedAt: number | null = null;
  private totalCalls = 0;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private lastFailureAt: number | null = null;
  private lastSuccessAt: number | null = null;

  private readonly failureThreshold: number;
  private readonly successThreshold: number;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number | undefined;
  private readonly onStateChange?: (from: CircuitState, to: CircuitState, name: string) => void;

  constructor(
    private readonly name: string,
    options: CircuitBreakerOptions = {}
  ) {
    super();
    this.failureThreshold = options.failureThreshold ?? 5;
    this.successThreshold = options.successThreshold ?? 2;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.timeoutMs = options.timeoutMs;
    this.onStateChange = options.onStateChange;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.totalCalls++;

    if (this.state === 'OPEN') {
      const cooldownRemaining = this.cooldownMs - (Date.now() - (this.openedAt ?? 0));
      if (cooldownRemaining > 0) {
        throw new CircuitBreakerOpenError(this.name, cooldownRemaining);
      }
      // Transition to HALF_OPEN to probe
      this.transitionTo('HALF_OPEN');
    }

    const wrappedFn = this.timeoutMs
      ? () =>
          Promise.race([
            fn(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`CircuitBreaker '${this.name}': call timed out after ${this.timeoutMs}ms`)), this.timeoutMs)
            ),
          ])
      : fn;

    try {
      const result = await wrappedFn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  private onSuccess(): void {
    this.totalSuccesses++;
    this.lastSuccessAt = Date.now();
    this.failureCount = 0;

    if (this.state === 'HALF_OPEN') {
      this.successCount++;
      if (this.successCount >= this.successThreshold) {
        this.transitionTo('CLOSED');
      }
    }
  }

  private onFailure(): void {
    this.totalFailures++;
    this.lastFailureAt = Date.now();
    this.failureCount++;
    this.successCount = 0;

    if (this.state === 'HALF_OPEN') {
      // Probe failed — back to OPEN
      this.transitionTo('OPEN');
    } else if (this.state === 'CLOSED' && this.failureCount >= this.failureThreshold) {
      this.transitionTo('OPEN');
    }
  }

  private transitionTo(next: CircuitState): void {
    const prev = this.state;
    this.state = next;

    if (next === 'OPEN') {
      this.openedAt = Date.now();
      this.successCount = 0;
    } else if (next === 'CLOSED') {
      this.failureCount = 0;
      this.successCount = 0;
      this.openedAt = null;
    } else if (next === 'HALF_OPEN') {
      this.successCount = 0;
    }

    this.emit('stateChange', prev, next, this.name);
    if (this.onStateChange) {
      this.onStateChange(prev, next, this.name);
    }

    console.warn(
      `[CircuitBreaker] '${this.name}': ${prev} → ${next}`,
      next === 'OPEN'
        ? `(${this.failureCount} consecutive failures, cooldown: ${this.cooldownMs}ms)`
        : ''
    );
  }

  getMetrics(): CircuitBreakerMetrics {
    return {
      state: this.state,
      failureCount: this.failureCount,
      successCount: this.successCount,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      lastFailureAt: this.lastFailureAt,
      lastSuccessAt: this.lastSuccessAt,
      openedAt: this.openedAt,
      cooldownMs: this.cooldownMs,
    };
  }

  getState(): CircuitState {
    return this.state;
  }

  /** Force-close the circuit (for testing / admin reset). */
  reset(): void {
    this.transitionTo('CLOSED');
  }
}

// ─── Global Registry ──────────────────────────────────────────────────────────

class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  get(name: string, options?: CircuitBreakerOptions): CircuitBreaker {
    if (!this.breakers.has(name)) {
      this.breakers.set(name, new CircuitBreaker(name, options));
    }
    return this.breakers.get(name)!;
  }

  getAllMetrics(): Record<string, CircuitBreakerMetrics> {
    const result: Record<string, CircuitBreakerMetrics> = {};
    for (const [name, cb] of this.breakers) {
      result[name] = cb.getMetrics();
    }
    return result;
  }

  reset(name: string): void {
    this.breakers.get(name)?.reset();
  }
}

export const circuitBreakerRegistry = new CircuitBreakerRegistry();

// ─── Pre-registered breakers for key downstream services ─────────────────────

export const transcriptionCircuitBreaker = circuitBreakerRegistry.get('transcription', {
  failureThreshold: 3,
  cooldownMs: 60_000,
  timeoutMs: 120_000,
});

export const storageCircuitBreaker = circuitBreakerRegistry.get('storage', {
  failureThreshold: 5,
  cooldownMs: 30_000,
  timeoutMs: 30_000,
});

export const aiServiceCircuitBreaker = circuitBreakerRegistry.get('ai_service', {
  failureThreshold: 4,
  cooldownMs: 45_000,
  timeoutMs: 90_000,
});

export const supabaseCircuitBreaker = circuitBreakerRegistry.get('supabase', {
  failureThreshold: 5,
  cooldownMs: 20_000,
  timeoutMs: 15_000,
});
