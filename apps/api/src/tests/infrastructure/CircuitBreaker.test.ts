/**
 * CircuitBreaker.test.ts — Unit tests for the CircuitBreaker class.
 * Verifies state machine transitions, fast-fail behavior, and half-open probe logic.
 */

import { CircuitBreaker, CircuitBreakerOpenError, circuitBreakerRegistry } from '../../infrastructure/CircuitBreaker';

describe('CircuitBreaker — State Machine', () => {
  let cb: CircuitBreaker;

  beforeEach(() => {
    cb = new CircuitBreaker('test', {
      failureThreshold: 3,
      successThreshold: 2,
      cooldownMs: 100, // very short for tests
    });
  });

  it('starts in CLOSED state', () => {
    expect(cb.getState()).toBe('CLOSED');
  });

  it('stays CLOSED after fewer failures than threshold', async () => {
    for (let i = 0; i < 2; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');
    }
    expect(cb.getState()).toBe('CLOSED');
  });

  it('opens after failureThreshold consecutive failures', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    expect(cb.getState()).toBe('OPEN');
  });

  it('throws CircuitBreakerOpenError when OPEN', async () => {
    const longCooldownCb = new CircuitBreaker('test-open', {
      failureThreshold: 3,
      successThreshold: 2,
      cooldownMs: 5000,
    });
    for (let i = 0; i < 3; i++) {
      await expect(longCooldownCb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    await expect(longCooldownCb.execute(() => Promise.resolve('ok'))).rejects.toBeInstanceOf(CircuitBreakerOpenError);
  });

  it('transitions to HALF_OPEN after cooldown', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    expect(cb.getState()).toBe('OPEN');

    await new Promise(r => setTimeout(r, 150)); // wait past cooldown

    // Next call should probe (HALF_OPEN) and succeed
    const result = await cb.execute(() => Promise.resolve('probe'));
    expect(result).toBe('probe');
    // After 1 success, still HALF_OPEN (threshold is 2)
    expect(cb.getState()).toBe('HALF_OPEN');
  });

  it('closes after successThreshold successes in HALF_OPEN', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    await new Promise(r => setTimeout(r, 150));

    await cb.execute(() => Promise.resolve('probe1'));
    await cb.execute(() => Promise.resolve('probe2'));
    expect(cb.getState()).toBe('CLOSED');
  });

  it('goes back to OPEN if probe fails in HALF_OPEN', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    await new Promise(r => setTimeout(r, 150));

    await expect(cb.execute(() => Promise.reject(new Error('probe failed')))).rejects.toThrow();
    expect(cb.getState()).toBe('OPEN');
  });

  it('resets failure count after a success in CLOSED state', async () => {
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    await cb.execute(() => Promise.resolve('reset'));
    // 2 more failures — should still be CLOSED (counter reset)
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    expect(cb.getState()).toBe('CLOSED');
  });

  it('reports correct metrics', async () => {
    await cb.execute(() => Promise.resolve('ok')).catch(() => {});
    await expect(cb.execute(() => Promise.reject(new Error('err')))).rejects.toThrow();

    const m = cb.getMetrics();
    expect(m.totalCalls).toBe(2);
    expect(m.totalSuccesses).toBe(1);
    expect(m.totalFailures).toBe(1);
    expect(m.state).toBe('CLOSED');
    expect(m.lastSuccessAt).toBeGreaterThan(0);
    expect(m.lastFailureAt).toBeGreaterThan(0);
  });

  it('force-reset moves back to CLOSED', async () => {
    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow();
    }
    expect(cb.getState()).toBe('OPEN');
    cb.reset();
    expect(cb.getState()).toBe('CLOSED');
  });
});

describe('CircuitBreakerRegistry', () => {
  it('returns same instance for same name', () => {
    const a = circuitBreakerRegistry.get('registry_test', { failureThreshold: 2 });
    const b = circuitBreakerRegistry.get('registry_test');
    expect(a).toBe(b);
  });

  it('getAllMetrics includes all registered breakers', () => {
    circuitBreakerRegistry.get('metrics_cb_a');
    circuitBreakerRegistry.get('metrics_cb_b');
    const metrics = circuitBreakerRegistry.getAllMetrics();
    expect(metrics).toHaveProperty('metrics_cb_a');
    expect(metrics).toHaveProperty('metrics_cb_b');
    expect(metrics['metrics_cb_a'].state).toBe('CLOSED');
  });
});
