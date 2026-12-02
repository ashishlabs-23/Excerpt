import { reconcileStaleLocalJobs } from '../../services/ZombieSweeperService';

describe('ZombieSweeperService — Stale Render Fan-In Reconciliation', () => {
  const nowMs = Date.parse('2026-12-02T18:00:00.000Z');
  const staleThresholdMs = 30 * 60 * 1000;

  it('transitions a waiting_render job stuck >30m with no active child render jobs to failed', () => {
    const queue = {
      jobs: {
        'job-stuck-85': {
          id: 'job-stuck-85',
          status: 'waiting_render',
          progress: 85,
          heartbeat_at: '2026-11-24T12:34:51.759Z',
          updated_at: '2026-11-24T12:22:09.368Z',
        },
      },
      renderJobs: {},
      clips: {},
    };

    const res = reconcileStaleLocalJobs(queue, nowMs, staleThresholdMs);
    expect(res.mutated).toBe(true);
    expect(res.updatedCount).toBe(1);
    expect(queue.jobs['job-stuck-85'].status).toBe('failed');
    expect((queue.jobs['job-stuck-85'] as any).failed_reason).toContain('Render fan-in stalled');
  });

  it('promotes waiting_render job to completed if all child renderJobs already completed', () => {
    const queue = {
      jobs: {
        'job-missed-callback': {
          id: 'job-missed-callback',
          status: 'waiting_render',
          progress: 85,
          updated_at: '2026-12-02T17:00:00.000Z',
        },
      },
      renderJobs: {
        r1: { id: 'r1', job_id: 'job-missed-callback', status: 'uploaded' },
        r2: { id: 'r2', job_id: 'job-missed-callback', status: 'completed' },
      },
    };

    const res = reconcileStaleLocalJobs(queue, nowMs, staleThresholdMs);
    expect(res.mutated).toBe(true);
    expect(queue.jobs['job-missed-callback'].status).toBe('completed');
    expect(queue.jobs['job-missed-callback'].progress).toBe(100);
  });

  it('leaves fresh waiting_render jobs (<30m) untouched', () => {
    const queue = {
      jobs: {
        'job-fresh': {
          id: 'job-fresh',
          status: 'waiting_render',
          progress: 85,
          heartbeat_at: '2026-12-02T17:50:00.000Z',
        },
      },
      renderJobs: {},
    };

    const res = reconcileStaleLocalJobs(queue, nowMs, staleThresholdMs);
    expect(res.mutated).toBe(false);
    expect(queue.jobs['job-fresh'].status).toBe('waiting_render');
  });
});
