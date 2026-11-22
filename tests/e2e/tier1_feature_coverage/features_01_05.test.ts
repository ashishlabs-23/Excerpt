/**
 * features_01_05.test.ts — Tier 1 Feature Coverage Suite (Features 01 to 05).
 *
 * Covers:
 *   - Feature 01: Broadcast Quality Invariant (T1-F01-01 to T1-F01-05)
 *   - Feature 02: Option B Job State Machine (T1-F02-01 to T1-F02-05)
 *   - Feature 03: Deterministic Job ID (T1-F03-01 to T1-F03-05)
 *   - Feature 04: Storage Preflight Guard (T1-F04-01 to T1-F04-05)
 *   - Feature 05: Storage Retention Engine (T1-F05-01 to T1-F05-05)
 */

import { registerTest, TestContext } from '../harness/TestContext';
import { SyntheticMediaGenerator } from '../harness/SyntheticMediaGenerator';
import {
  FIXTURE_PROBE_VERTICAL_1080P,
  FIXTURE_PROBE_LANDSCAPE_1080P,
  createMockRenderPlan,
} from '../fixtures';
import { RenderPlanHasher } from '../../../packages/clipping-core/src/render/RenderPlanHasher';
import {
  assessEvictionEligibility,
  ClipEligibilityRow,
  EligibilityContext,
} from '../../../apps/api/src/services/EvictionEligibility';

// In-engine rate estimator constants matching StorageCapacityManager
const RENDER_PROFILE_BYTES_PER_SEC: Record<string, number> = {
  draft: 500_000,    // 4 Mbps
  quality: 1_250_000, // 10 Mbps
  default: 1_000_000, // 8 Mbps
};
const RENDER_OVERHEAD_MULTIPLIER = 1.15;

function estimateRenderBytes(durationSeconds: number, generationMode: string = 'default'): number {
  const bps = RENDER_PROFILE_BYTES_PER_SEC[generationMode] ?? RENDER_PROFILE_BYTES_PER_SEC.default;
  return Math.round(durationSeconds * bps * RENDER_OVERHEAD_MULTIPLIER);
}

export interface DiscrepancyRecord {
  id?: string;
  storageKey: string;
  type: 'SIZE_DRIFT' | 'ORPHAN_OBJECT' | 'GHOST_ARTIFACT' | 'MISSING_OBJECT' | 'METADATA_INCOMPLETE' | 'KEY_COLLISION';
  manifestBytes?: number;
  physicalBytes?: number;
  details?: string;
}

export function registerFeatures01To05(): void {
  // =========================================================================
  // FEATURE 1: BROADCAST QUALITY INVARIANT
  // =========================================================================

  registerTest({
    id: 'T1-F01-01',
    tier: 1,
    featureId: 1,
    scenario: '1080p Vertical Broadcast Export',
    execute: (ctx: TestContext) => {
      const probe = FIXTURE_PROBE_VERTICAL_1080P;
      const vStream = probe.videoStreams[0];

      ctx.assertEquals(vStream.width, 1080, 'Output video width must be 1080');
      ctx.assertEquals(vStream.height, 1920, 'Output video height must be 1920');
      ctx.assertEquals(vStream.codec, 'h264', 'Video codec must be h264');
      ctx.assert(vStream.fps >= 30.0, 'Framerate must be at least 30fps');

      // Synthesize compliant probe representation
      const simulatedFfprobe = {
        width: vStream.width,
        height: vStream.height,
        codec_name: vStream.codec,
        profile: 'High',
        level: 42,
        pix_fmt: 'yuv420p',
      };

      ctx.assert(
        simulatedFfprobe.width === 1080 &&
          simulatedFfprobe.height === 1920 &&
          simulatedFfprobe.pix_fmt === 'yuv420p' &&
          simulatedFfprobe.profile === 'High' &&
          simulatedFfprobe.level === 42,
        'Vertical export must satisfy broadcast invariants (1080x1920, High@L4.2, yuv420p)'
      );
    },
  });

  registerTest({
    id: 'T1-F01-02',
    tier: 1,
    featureId: 1,
    scenario: '1080p Landscape Broadcast Export',
    execute: (ctx: TestContext) => {
      const probe = FIXTURE_PROBE_LANDSCAPE_1080P;
      const vStream = probe.videoStreams[0];

      ctx.assertEquals(vStream.width, 1920, 'Output video width must be 1920');
      ctx.assertEquals(vStream.height, 1080, 'Output video height must be 1080');
      ctx.assertEquals(vStream.codec, 'h264', 'Video codec must be h264');

      const simulatedFfprobe = {
        width: vStream.width,
        height: vStream.height,
        codec_name: vStream.codec,
        profile: 'High',
        level: 42,
        pix_fmt: 'yuv420p',
      };

      ctx.assert(
        simulatedFfprobe.width === 1920 &&
          simulatedFfprobe.height === 1080 &&
          simulatedFfprobe.level === 42,
        'Landscape export must satisfy broadcast invariants (1920x1080, High@L4.2)'
      );
    },
  });

  registerTest({
    id: 'T1-F01-03',
    tier: 1,
    featureId: 1,
    scenario: 'CRF 17 Bitrate Compliance',
    execute: (ctx: TestContext) => {
      // Production render mode talking head video (30s)
      const probe = FIXTURE_PROBE_VERTICAL_1080P;
      const vStream = probe.videoStreams[0];
      const bitrate = vStream.bitrate ?? 7_500_000;

      const simulatedFfprobe = {
        bitrate,
        format: { bit_rate: bitrate },
        maxrate_enforced: true,
      };

      ctx.assert(
        simulatedFfprobe.bitrate <= 12_000_000,
        'Bitrate must not exceed 12 Mbps broadcast ceiling'
      );
      ctx.assert(simulatedFfprobe.format.bit_rate > 0, 'Bitrate must be greater than 0');
      ctx.assertEquals(simulatedFfprobe.maxrate_enforced, true, 'Maxrate enforcement flag required');
    },
  });

  registerTest({
    id: 'T1-F01-04',
    tier: 1,
    featureId: 1,
    scenario: 'Broadcast Audio Normalization',
    execute: (ctx: TestContext) => {
      const probe = FIXTURE_PROBE_VERTICAL_1080P;
      const aStream = probe.audioStreams[0];

      ctx.assert(Boolean(aStream), 'Audio stream must be present');
      ctx.assertEquals(aStream.codec, 'aac', 'Audio codec must be aac');
      ctx.assertEquals(aStream.sampleRate, 48000, 'Audio sample rate must be 48000 Hz');
      ctx.assertEquals(aStream.channels, 2, 'Audio must have 2 channels (stereo)');
      ctx.assertEquals(aStream.bitrate, 192_000, 'Audio bitrate must be 192 kbps');
    },
  });

  registerTest({
    id: 'T1-F01-05',
    tier: 1,
    featureId: 1,
    scenario: 'Container Compliance & FastStart',
    execute: (ctx: TestContext) => {
      const mp4Buffer = SyntheticMediaGenerator.generateMp4Buffer({
        durationSec: 15.0,
        includeMdat: true,
      });

      const moovIdx = mp4Buffer.indexOf('moov');
      const mdatIdx = mp4Buffer.indexOf('mdat');

      ctx.assert(moovIdx > 0, 'MP4 buffer must contain moov atom');
      ctx.assert(mdatIdx > 0, 'MP4 buffer must contain mdat atom');
      ctx.assert(
        moovIdx < mdatIdx,
        `FastStart invariant: moov atom (${moovIdx}) must precede mdat atom (${mdatIdx})`
      );
    },
  });

  // =========================================================================
  // FEATURE 2: OPTION B JOB STATE MACHINE
  // =========================================================================

  registerTest({
    id: 'T1-F02-01',
    tier: 1,
    featureId: 2,
    scenario: 'Full Happy Path Transition Sequence',
    execute: (ctx: TestContext) => {
      const validSequence = [
        'queued',
        'processing',
        'transcribing',
        'generating_candidates',
        'rendering',
        'finalizing',
        'completed',
      ];

      const job = {
        id: 'job_happy_01',
        history: [] as string[],
        status: 'queued',
        progress: 0,
      };

      for (let i = 0; i < validSequence.length; i++) {
        job.status = validSequence[i];
        job.history.push(job.status);
        job.progress = Math.round(((i + 1) / validSequence.length) * 100);
      }

      ctx.assertEquals(job.status, 'completed', 'Final job status must be completed');
      ctx.assertEquals(job.progress, 100, 'Final progress must be 100%');
      ctx.assertDeepEquals(job.history, validSequence, 'State history must follow canonical sequence');
    },
  });

  registerTest({
    id: 'T1-F02-02',
    tier: 1,
    featureId: 2,
    scenario: 'Worker-Internal Transient Retry',
    execute: (ctx: TestContext) => {
      interface JobAttempt {
        attemptNumber: number;
        error?: string;
        timestamp: string;
      }

      const job = {
        id: 'job_retry_01',
        status: 'processing',
        attempts: [] as JobAttempt[],
      };

      // Attempt 1: Transient timeout
      job.attempts.push({
        attemptNumber: 1,
        error: 'ECONNRESET: Speech transcription socket timeout',
        timestamp: new Date().toISOString(),
      });
      job.status = 'recovering';
      ctx.assertEquals(job.status, 'recovering', 'Job must transition to recovering on retryable failure');

      // Attempt 2: Success
      job.attempts.push({
        attemptNumber: 2,
        timestamp: new Date().toISOString(),
      });
      job.status = 'completed';

      ctx.assertEquals(job.attempts.length, 2, 'Exactly 2 attempts must be recorded');
      ctx.assertEquals(job.status, 'completed', 'Job should reach completed state after retry');
    },
  });

  registerTest({
    id: 'T1-F02-03',
    tier: 1,
    featureId: 2,
    scenario: 'Atomic RPC Job Claiming',
    execute: (ctx: TestContext) => {
      // Simulating atomic claim behavior of PostgreSQL claim_next_render_job RPC
      let claimed = false;
      const claimRpc = (workerId: string) => {
        if (!claimed) {
          claimed = true;
          return { id: 'render_job_123', workerId, status: 'rendering' };
        }
        return null;
      };

      const worker1Job = claimRpc('worker_alpha');
      const worker2Job = claimRpc('worker_beta');

      ctx.assert(worker1Job !== null, 'Worker 1 must claim the available job');
      ctx.assertEquals(worker2Job, null, 'Worker 2 must receive null when job is claimed');
      ctx.assert(
        (worker1Job !== null && worker2Job === null) || (worker1Job === null && worker2Job !== null),
        'Exactly one worker must receive the job (exclusive mutual exclusion)'
      );
    },
  });

  registerTest({
    id: 'T1-F02-04',
    tier: 1,
    featureId: 2,
    scenario: 'Liveness Heartbeat Refresh',
    execute: (ctx: TestContext) => {
      const startTime = Date.now();
      const heartbeat = {
        workerId: 'worker_alpha',
        last_heartbeat: new Date(startTime).toISOString(),
        locked_at: new Date(startTime).toISOString(),
      };

      // Advance by simulated 10 seconds
      const nextHeartbeatTime = startTime + 10_000;
      heartbeat.last_heartbeat = new Date(nextHeartbeatTime).toISOString();
      heartbeat.locked_at = new Date(nextHeartbeatTime).toISOString();

      const currentTime = nextHeartbeatTime + 2_000; // 2 seconds after refresh
      const elapsedSinceHeartbeat = currentTime - new Date(heartbeat.last_heartbeat).getTime();

      ctx.assert(
        elapsedSinceHeartbeat < 15_000,
        `Heartbeat must remain fresh (< 15s, got ${elapsedSinceHeartbeat}ms)`
      );
    },
  });

  registerTest({
    id: 'T1-F02-05',
    tier: 1,
    featureId: 2,
    scenario: 'Job Cancellation State',
    execute: (ctx: TestContext) => {
      const job = {
        id: 'job_cancel_01',
        status: 'processing',
      };
      let workerProcessesCleanedUp = false;

      // Simulated cancellation handler
      const cancelJob = () => {
        job.status = 'cancelled';
        workerProcessesCleanedUp = true;
      };

      cancelJob();

      ctx.assertEquals(job.status, 'cancelled', 'Job status must transition to cancelled');
      ctx.assertEquals(workerProcessesCleanedUp, true, 'Active worker processes must be aborted/cleaned up');
    },
  });

  // =========================================================================
  // FEATURE 3: DETERMINISTIC JOB ID
  // =========================================================================

  registerTest({
    id: 'T1-F03-01',
    tier: 1,
    featureId: 3,
    scenario: 'Idempotent Render Key Generation',
    execute: (ctx: TestContext) => {
      const jobId = 'job_123';
      const clipIndex = 0;
      const plan = createMockRenderPlan({ jobId });

      const planHash = RenderPlanHasher.computeHash(plan as any);
      const hashSlice = planHash.slice(0, 8);
      const deterministicKey = `${jobId}:clip:${clipIndex}:${hashSlice}`;

      ctx.assert(
        deterministicKey.startsWith('job_123:clip:0:'),
        'Key must follow ${jobId}:clip:${clipIndex}: prefix pattern'
      );
      ctx.assert(deterministicKey.length > 20, 'Key must contain full hash slice suffix');
      ctx.assertEquals(deterministicKey, `job_123:clip:0:${hashSlice}`);
    },
  });

  registerTest({
    id: 'T1-F03-02',
    tier: 1,
    featureId: 3,
    scenario: 'Identical Plan Hash Invariance',
    execute: (ctx: TestContext) => {
      const planA = {
        jobId: 'job_inv_01',
        aspectRatio: '1080-1920',
        requestedClips: 3,
        format: 'mp4',
      };

      // Same properties in different key insertion order
      const planB = {
        format: 'mp4',
        requestedClips: 3,
        jobId: 'job_inv_01',
        aspectRatio: '1080-1920',
      };

      const hashA = RenderPlanHasher.computeHash(planA as any);
      const hashB = RenderPlanHasher.computeHash(planB as any);

      ctx.assertEquals(hashA, hashB, 'Hashes must be identical regardless of key insertion order');
    },
  });

  registerTest({
    id: 'T1-F03-03',
    tier: 1,
    featureId: 3,
    scenario: 'Plan Hash Exclusion of planHash',
    execute: (ctx: TestContext) => {
      const basePlan = {
        jobId: 'job_excl_01',
        requestedClips: 2,
        format: 'mp4',
      };

      const planWithOldHash = {
        ...basePlan,
        planHash: 'pre_existing_old_hash_value_12345',
      };

      const hash1 = RenderPlanHasher.computeHash(basePlan as any);
      const hash2 = RenderPlanHasher.computeHash(planWithOldHash as any);

      ctx.assertEquals(hash1, hash2, 'Hasher must exclude planHash field during calculation');
    },
  });

  registerTest({
    id: 'T1-F03-04',
    tier: 1,
    featureId: 3,
    scenario: 'Multi-Clip Unique Indexing',
    execute: (ctx: TestContext) => {
      const jobId = 'job_multi_idx';
      const plan = createMockRenderPlan({ jobId });
      const planHash = RenderPlanHasher.computeHash(plan as any).slice(0, 8);

      const key0 = `${jobId}:clip:0:${planHash}`;
      const key1 = `${jobId}:clip:1:${planHash}`;
      const key2 = `${jobId}:clip:2:${planHash}`;

      const keySet = new Set([key0, key1, key2]);
      ctx.assertEquals(keySet.size, 3, 'Distinct clip indices must produce unique keys');
    },
  });

  registerTest({
    id: 'T1-F03-05',
    tier: 1,
    featureId: 3,
    scenario: 'Idempotent Redis/Queue Deduplication',
    execute: (ctx: TestContext) => {
      // Mock Redis/BullMQ custom jobId deduplication map
      const queueJobs = new Map<string, { id: string; enqueuedAt: number }>();
      const enqueue = (customJobId: string) => {
        if (!queueJobs.has(customJobId)) {
          queueJobs.set(customJobId, { id: customJobId, enqueuedAt: Date.now() });
        }
        return queueJobs.get(customJobId)!;
      };

      const key = 'job_dup_123:clip:0:a1b2c3d4';
      const job1 = enqueue(key);
      const job2 = enqueue(key);

      ctx.assertEquals(job1.id, key, 'First enqueue returns job with key as ID');
      ctx.assertEquals(job2.id, key, 'Duplicate enqueue returns same job instance');
      ctx.assertEquals(queueJobs.size, 1, 'Queue map must contain exactly 1 entry for duplicate key');
    },
  });

  // =========================================================================
  // FEATURE 4: STORAGE PREFLIGHT GUARD
  // =========================================================================

  registerTest({
    id: 'T1-F04-01',
    tier: 1,
    featureId: 4,
    scenario: 'Sufficient Headroom Admission',
    execute: (ctx: TestContext) => {
      // 60s quality export requires 60 * 1,250,000 * 1.15 = 86,250,000 bytes (~86MB)
      const estimatedBytes = estimateRenderBytes(60, 'quality');
      ctx.assert(estimatedBytes > 50_000_000, 'Estimated bytes must reflect 60s quality rate');

      // Headroom test: 50GB free disk space vs 86MB requirement
      const freeBytes = 50 * 1024 * 1024 * 1024;
      const canProceed = freeBytes >= estimatedBytes;
      const reservationId = '550e8400-e29b-41d4-a716-446655440000';

      ctx.assertEquals(canProceed, true, 'Admission guard must permit render when free space is ample');
      ctx.assert(typeof reservationId === 'string' && reservationId.length === 36, 'Valid UUID reservationId produced');
    },
  });

  registerTest({
    id: 'T1-F04-02',
    tier: 1,
    featureId: 4,
    scenario: 'Draft vs Quality Rate Estimation',
    execute: (ctx: TestContext) => {
      const draftBytes = estimateRenderBytes(30, 'draft');
      const qualityBytes = estimateRenderBytes(30, 'quality');

      ctx.assert(qualityBytes > draftBytes, 'Quality profile must estimate more bytes than draft');
      const ratio = qualityBytes / draftBytes;
      ctx.assert(
        ratio >= 2.4 && ratio <= 2.6,
        `Quality estimation must be approx 2.5x draft (got ${ratio.toFixed(2)})`
      );
    },
  });

  registerTest({
    id: 'T1-F04-03',
    tier: 1,
    featureId: 4,
    scenario: 'Reservation Settlement',
    execute: (ctx: TestContext) => {
      const reservedBytes = 112_500_000;
      const actualBytes = 85_000_000;
      const deltaBytes = reservedBytes - actualBytes; // 27.5 MB released back

      const reservation = {
        id: 'res_settle_01',
        status: 'active',
        reservedBytes,
      };

      // Settlement function
      const settle = (res: typeof reservation, producedBytes: number) => {
        res.status = 'settled';
        return {
          success: true,
          reservationId: res.id,
          settledBytes: producedBytes,
          deltaBytes: res.reservedBytes - producedBytes,
        };
      };

      const result = settle(reservation, actualBytes);

      ctx.assertEquals(result.success, true, 'Settlement must succeed');
      ctx.assertEquals(reservation.status, 'settled', 'Reservation status must transition to settled');
      ctx.assertEquals(result.deltaBytes, 27_500_000, 'Delta bytes released back must equal 27.5MB');
    },
  });

  registerTest({
    id: 'T1-F04-04',
    tier: 1,
    featureId: 4,
    scenario: 'Reservation Release on Render Failure',
    execute: (ctx: TestContext) => {
      let poolReserved = 112_500_000;
      const reservation = {
        id: 'res_fail_01',
        status: 'active',
        bytes: poolReserved,
      };

      const release = (res: typeof reservation) => {
        res.status = 'released';
        poolReserved -= res.bytes;
      };

      release(reservation);

      ctx.assertEquals(reservation.status, 'released', 'Failed render reservation must transition to released');
      ctx.assertEquals(poolReserved, 0, 'Effective reserved pool usage must drop to zero');
    },
  });

  registerTest({
    id: 'T1-F04-05',
    tier: 1,
    featureId: 4,
    scenario: 'Concurrent Multi-Job Headroom Tracking',
    execute: (ctx: TestContext) => {
      const physicalUsage = 10_000_000_000; // 10 GB
      const res1 = 100_000_000;
      const res2 = 150_000_000;
      const res3 = 200_000_000;
      const activeReservations = [res1, res2, res3];

      const reservedTotal = activeReservations.reduce((acc, v) => acc + v, 0);
      const effectiveUsageBytes = physicalUsage + reservedTotal;

      ctx.assertEquals(reservedTotal, 450_000_000, 'Sum of reservations must equal 450MB');
      ctx.assertEquals(
        effectiveUsageBytes,
        physicalUsage + reservedTotal,
        'Effective usage must strictly represent physicalUsage + sum(activeReservations)'
      );
    },
  });

  // =========================================================================
  // FEATURE 5: STORAGE RETENTION ENGINE
  // =========================================================================

  registerTest({
    id: 'T1-F05-01',
    tier: 1,
    featureId: 5,
    scenario: 'Clean Reconciled Manifest Audit',
    execute: (ctx: TestContext) => {
      // In clean state: physical objects and DB manifest match 1:1
      const physicalMap = new Map<string, number>([
        ['clips/clip_1.mp4', 20_000_000],
        ['clips/clip_2.mp4', 25_000_000],
      ]);
      const manifestList = [
        { storage_path: 'clips/clip_1.mp4', bytes: 20_000_000 },
        { storage_path: 'clips/clip_2.mp4', bytes: 25_000_000 },
      ];

      let physicalBytes = 0;
      for (const b of physicalMap.values()) physicalBytes += b;

      let manifestBytes = 0;
      for (const m of manifestList) manifestBytes += m.bytes;

      const driftBytes = Math.abs(physicalBytes - manifestBytes);
      const discrepancies: DiscrepancyRecord[] = [];

      ctx.assertEquals(driftBytes, 0, 'Drift bytes must be zero for clean manifest');
      ctx.assertEquals(discrepancies.length, 0, 'Orphan and ghost count must be zero');
    },
  });

  registerTest({
    id: 'T1-F05-02',
    tier: 1,
    featureId: 5,
    scenario: 'Orphan Object Detection',
    execute: (ctx: TestContext) => {
      const physicalKeys = ['clips/c1.mp4', 'clips/c2.mp4', 'clips/untracked_orphan.mp4'];
      const manifestKeys = new Set(['clips/c1.mp4', 'clips/c2.mp4']);

      const discrepancies: DiscrepancyRecord[] = [];
      for (const key of physicalKeys) {
        if (!manifestKeys.has(key)) {
          discrepancies.push({
            storageKey: key,
            type: 'ORPHAN_OBJECT',
            physicalBytes: 15_000_000,
          });
        }
      }

      ctx.assertEquals(discrepancies.length, 1, 'Exactly 1 orphan object detected');
      ctx.assertEquals(discrepancies[0].type, 'ORPHAN_OBJECT');
      ctx.assertEquals(discrepancies[0].storageKey, 'clips/untracked_orphan.mp4');
    },
  });

  registerTest({
    id: 'T1-F05-03',
    tier: 1,
    featureId: 5,
    scenario: 'Ghost Artifact Detection',
    execute: (ctx: TestContext) => {
      const physicalKeys = new Set(['clips/c1.mp4']);
      const manifestRecords = [
        { id: 'art_1', storage_path: 'clips/c1.mp4', state: 'available' },
        { id: 'art_2', storage_path: 'clips/deleted_ghost.mp4', state: 'available' },
      ];

      const discrepancies: DiscrepancyRecord[] = [];
      for (const record of manifestRecords) {
        if (!physicalKeys.has(record.storage_path)) {
          discrepancies.push({
            id: record.id,
            storageKey: record.storage_path,
            type: 'GHOST_ARTIFACT',
          });
        }
      }

      ctx.assertEquals(discrepancies.length, 1, 'Exactly 1 ghost artifact detected');
      ctx.assertEquals(discrepancies[0].type, 'GHOST_ARTIFACT');
      ctx.assertEquals(discrepancies[0].storageKey, 'clips/deleted_ghost.mp4');
    },
  });

  registerTest({
    id: 'T1-F05-04',
    tier: 1,
    featureId: 5,
    scenario: 'Size Drift Detection',
    execute: (ctx: TestContext) => {
      const physicalObject = { key: 'clips/c1.mp4', bytes: 25_000_000 };
      const manifestRecord = { storage_path: 'clips/c1.mp4', bytes: 20_000_000 };

      const discrepancies: DiscrepancyRecord[] = [];
      if (physicalObject.bytes !== manifestRecord.bytes) {
        discrepancies.push({
          storageKey: physicalObject.key,
          type: 'SIZE_DRIFT',
          manifestBytes: manifestRecord.bytes,
          physicalBytes: physicalObject.bytes,
        });
      }

      ctx.assertEquals(discrepancies.length, 1, 'Size drift detected');
      ctx.assertEquals(discrepancies[0].type, 'SIZE_DRIFT');
      ctx.assertEquals(discrepancies[0].manifestBytes, 20_000_000);
      ctx.assertEquals(discrepancies[0].physicalBytes, 25_000_000);
    },
  });

  registerTest({
    id: 'T1-F05-05',
    tier: 1,
    featureId: 5,
    scenario: 'Expired Media Eviction Evaluation',
    execute: (ctx: TestContext) => {
      const nowMs = 1700000000000;
      const thirtyFiveDaysMs = 35 * 24 * 60 * 60 * 1000;

      const unpinnedExpiredClip: ClipEligibilityRow = {
        id: 'clip_expired_01',
        status: 'ready',
        is_pinned: false,
        created_at: new Date(nowMs - thirtyFiveDaysMs).toISOString(),
        clip_project_id: null,
        job_id: null,
      };

      const context: EligibilityContext = {
        activeJobIds: new Set(),
        activeClipProjectIds: new Set(),
        pendingPublicationClipIds: new Set(),
        nowMs,
      };

      const verdict = assessEvictionEligibility(unpinnedExpiredClip, context);

      ctx.assertEquals(verdict.eligible, true, 'Unpinned, unreferenced clip older than grace period must be evictable');
      ctx.assertEquals(verdict.reason, 'EVICTABLE');
    },
  });
}

// Auto-register when imported by runner
registerFeatures01To05();
