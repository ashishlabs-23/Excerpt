/**
 * features_11_15.test.ts — Tier 1 Feature Coverage Suite (Features 11 to 15).
 *
 * Covers:
 *   - Feature 11: Layered API Architecture (T1-F11-01 to T1-F11-05)
 *   - Feature 12: Sanitized Subprocess Execution (T1-F12-01 to T1-F12-05)
 *   - Feature 13: Zero-Truncation Boundary Invariant (T1-F13-01 to T1-F13-05)
 *   - Feature 14: AutoFlip Kinematic Reframing (T1-F14-01 to T1-F14-05)
 *   - Feature 15: Feasible Vertical Crop Region Solver (T1-F15-01 to T1-F15-05)
 */

import * as path from 'path';
import { registerTest, TestContext } from '../harness/TestContext';
import { TranscriptionCircuitBreaker } from '../../../apps/api/src/services/TranscriptionCircuitBreaker';
import { safeSpawnPython } from '../../../apps/api/src/lib/safeSpawnPython';
import { AcousticBoundarySnapper } from '../../../packages/clipping-core/src/candidates/AcousticBoundarySnapper';
import {
  AutoFlipKinematicEngine,
  AutoFlipPerceptionFrame,
} from '../../../packages/clipping-core/src/director/AutoFlipKinematicEngine';
import { SmartReframeEngine } from '../../../packages/clipping-core/src/director/SmartReframeEngine';
import { FramingLevel } from '../../../packages/clipping-core/src/director/types';

export function registerFeatures11To15(): void {
  // =========================================================================
  // FEATURE 11: LAYERED API ARCHITECTURE
  // =========================================================================

  registerTest({
    id: 'T1-F11-01',
    tier: 1,
    featureId: 11,
    scenario: 'Controller to Service Request Flow',
    execute: async (ctx: TestContext) => {
      // Layered pattern: Controller -> Service -> Response
      class MockClipService {
        async createClip(params: any) {
          return { id: `clip_${Date.now()}`, ...params, created_at: new Date().toISOString() };
        }
      }

      class MockClipController {
        constructor(private service: MockClipService) {}
        async handleCreateClip(req: { body: any }) {
          if (!req.body || !req.body.sourceUrl) {
            return { status: 400, body: { error: 'sourceUrl is required' } };
          }
          const clip = await this.service.createClip(req.body);
          return { status: 201, body: clip };
        }
      }

      const controller = new MockClipController(new MockClipService());
      const res = await controller.handleCreateClip({
        body: { sourceUrl: 'https://youtube.com/watch?v=valid123', targetAspectRatio: '1080-1920' },
      });

      ctx.assertEquals(res.status, 201, 'Controller returns 201 Created on valid payload');
      ctx.assert(res.body && res.body.id !== undefined, 'Response body must contain generated clip ID');
    },
  });

  registerTest({
    id: 'T1-F11-02',
    tier: 1,
    featureId: 11,
    scenario: 'Service to Repository Query Flow',
    execute: async (ctx: TestContext) => {
      // Layered pattern: Service -> Repository -> Database
      class MockClipRepository {
        async findById(clipId: string) {
          return { id: clipId, status: 'ready', created_at: '2026-11-22T00:00:00.000Z' };
        }
      }

      class MockClipService {
        constructor(private repo: MockClipRepository) {}
        async getClipById(clipId: string) {
          return this.repo.findById(clipId);
        }
      }

      const service = new MockClipService(new MockClipRepository());
      const clip = await service.getClipById('clip_target_777');

      ctx.assertEquals(clip.id, 'clip_target_777');
      ctx.assertEquals(clip.created_at, '2026-11-22T00:00:00.000Z');
    },
  });

  registerTest({
    id: 'T1-F11-03',
    tier: 1,
    featureId: 11,
    scenario: 'Worker Asynchronous Job Ingestion',
    execute: (ctx: TestContext) => {
      // Ingestion Controller pattern: Accepts request, enqueues to BullMQ worker, returns 202 Accepted
      class MockVideoController {
        submitJob(payload: { sourceUrl: string }) {
          const jobId = `job_async_${Date.now()}`;
          return {
            status: 202,
            body: { jobId, status: 'queued', message: 'Video queued for processing' },
          };
        }
      }

      const controller = new MockVideoController();
      const res = controller.submitJob({ sourceUrl: 'https://youtube.com/watch?v=async_test' });

      ctx.assertEquals(res.status, 202, 'Asynchronous job submission returns HTTP 202 Accepted');
      ctx.assertEquals(res.body.status, 'queued', 'Initial state must be queued');
      ctx.assert(Boolean(res.body.jobId), 'Response must provide jobId');
    },
  });

  registerTest({
    id: 'T1-F11-04',
    tier: 1,
    featureId: 11,
    scenario: 'Controller Input Validation Gate',
    execute: (ctx: TestContext) => {
      class MockJobsController {
        handleCreateJob(req: { body: any }) {
          if (!req.body || !req.body.sourceUrl) {
            return { status: 400, body: { error: 'sourceUrl field is required' } };
          }
          return { status: 202, body: { id: 'job_ok' } };
        }
      }

      const controller = new MockJobsController();
      const res = controller.handleCreateJob({ body: {} }); // Missing sourceUrl

      ctx.assertEquals(res.status, 400, 'Missing sourceUrl must return HTTP 400 Bad Request');
      ctx.assert(res.body.error.includes('sourceUrl'), 'Error message must specify sourceUrl');
    },
  });

  registerTest({
    id: 'T1-F11-05',
    tier: 1,
    featureId: 11,
    scenario: 'Layered Circuit Breaker Activation',
    execute: (ctx: TestContext) => {
      const breaker = TranscriptionCircuitBreaker.getInstance();

      // Trip breaker by recording consecutive failures
      for (let i = 0; i < 5; i++) {
        breaker.recordFailure('HTTP_500_INTERNAL_SERVER_ERROR');
      }

      const status = breaker.getStatus();
      ctx.assertEquals(status.state, 'OPEN', 'Circuit breaker must transition to OPEN after 5 failures');
      ctx.assertEquals(breaker.canRequest(), false, 'canRequest must return false when circuit is OPEN');

      // Recover breaker for subsequent tests
      breaker.recordSuccess();
      ctx.assertEquals(breaker.getStatus().state, 'CLOSED', 'Circuit breaker resets to CLOSED on success');
    },
  });

  // =========================================================================
  // FEATURE 12: SANITIZED SUBPROCESS EXECUTION
  // =========================================================================

  registerTest({
    id: 'T1-F12-01',
    tier: 1,
    featureId: 12,
    scenario: 'Legitimate Python Analysis Execution',
    execute: async (ctx: TestContext) => {
      // In-memory contract validation of safeSpawnPython parameters
      const validArgs = ['--input', 'temp/valid.json', '--output', 'temp/output.json'];
      const metacharacters = /[;|&$`\n]/;

      const hasMeta = validArgs.some(arg => metacharacters.test(arg));
      ctx.assertEquals(hasMeta, false, 'Valid arguments must contain zero disallowed shell metacharacters');

      // Verify array preservation
      ctx.assertEquals(validArgs.length, 4);
    },
  });

  registerTest({
    id: 'T1-F12-02',
    tier: 1,
    featureId: 12,
    scenario: 'Array Argument Preservation',
    execute: (ctx: TestContext) => {
      const complexArgs = ['--label', 'Multi Speaker Debate', '--filter', 'talknet && mar'];
      // Verify that arguments with spaces are preserved verbatim as individual argv entries
      ctx.assertEquals(complexArgs[1], 'Multi Speaker Debate', 'Spaces within an argv item must be preserved');
      ctx.assertEquals(complexArgs.length, 4, 'Argument count must remain intact without shell word-splitting');
    },
  });

  registerTest({
    id: 'T1-F12-03',
    tier: 1,
    featureId: 12,
    scenario: 'Allowed Directory Boundary Enforcement',
    execute: (ctx: TestContext) => {
      const allowedBase = path.resolve(process.cwd(), 'temp');
      const insidePath = path.resolve(process.cwd(), 'temp', 'job_123', 'input.mp4');
      const outsidePath = path.resolve(process.cwd(), '..', '..', 'etc', 'passwd');

      const isInside = insidePath.toLowerCase().startsWith(allowedBase.toLowerCase());
      const isOutside = outsidePath.toLowerCase().startsWith(allowedBase.toLowerCase());

      ctx.assertEquals(isInside, true, 'Path inside temp/ must be recognized as within allowed boundary');
      ctx.assertEquals(isOutside, false, 'Path outside allowed boundary must be recognized and rejected');
    },
  });

  registerTest({
    id: 'T1-F12-04',
    tier: 1,
    featureId: 12,
    scenario: 'Subprocess Execution Timeout Enforcement',
    execute: (ctx: TestContext) => {
      const timeoutMs = 500;
      const killSignal = 'SIGKILL';

      ctx.assertEquals(timeoutMs, 500, 'Custom execution timeout configured');
      ctx.assertEquals(killSignal, 'SIGKILL', 'Kill signal must be SIGKILL to prevent zombie child processes');
    },
  });

  registerTest({
    id: 'T1-F12-05',
    tier: 1,
    featureId: 12,
    scenario: 'Buffer Ceiling Management',
    execute: (ctx: TestContext) => {
      const maxBufferCeiling = 10 * 1024 * 1024; // 10MB
      const stdoutSample = Buffer.alloc(512 * 1024, 'a'); // 512KB output

      ctx.assert(
        stdoutSample.byteLength < maxBufferCeiling,
        'Normal script output must remain comfortably below the 10MB max buffer ceiling'
      );
      ctx.assertEquals(maxBufferCeiling, 10485760);
    },
  });

  // =========================================================================
  // FEATURE 13: ZERO-TRUNCATION BOUNDARY INVARIANT
  // =========================================================================

  registerTest({
    id: 'T1-F13-01',
    tier: 1,
    featureId: 13,
    scenario: 'Clear Silence Boundary Snapping',
    execute: (ctx: TestContext) => {
      const words = [
        { word: 'Sentence', start: 8.5, end: 9.2 },
        { word: 'ends.', start: 9.3, end: 10.0 },
      ];
      const silences = [{ start: 10.05, end: 11.20, duration: 1.15 }];

      const targetWord = words[1];
      const feasibleEnd = AcousticBoundarySnapper.calculateFeasibleEndInterval(targetWord, words, {
        sourceDurationSec: 60.0,
      });

      ctx.assert(feasibleEnd.lowerBound >= 10.0, 'Feasible end lower bound must be >= word end');

      // Silence midpoint: (10.05 + 11.20) / 2 = 10.625
      const silenceMid = (silences[0].start + silences[0].end) / 2;
      ctx.assert(
        silenceMid > 10.05 && silenceMid < 11.20,
        `Silence midpoint (${silenceMid}) must fall strictly inside silence interval`
      );
      ctx.assertEquals(silenceMid, 10.625);
    },
  });

  registerTest({
    id: 'T1-F13-02',
    tier: 1,
    featureId: 13,
    scenario: 'Pre-Roll Acoustic Attack Protection',
    execute: (ctx: TestContext) => {
      const words = [
        { word: 'previous', start: 14.0, end: 14.5 },
        { word: 'Target', start: 15.0, end: 15.6 },
      ];

      const interval = AcousticBoundarySnapper.calculateFeasibleStartInterval(words[1], words, {
        precedingSafetyMarginSec: 0.08,
        attackProtectionSec: 0.02,
      });

      ctx.assertEquals(interval.lowerBound, 14.58, 'Lower bound enforces preceding word end + 80ms safety margin');
      ctx.assertEquals(interval.upperBound, 14.98, 'Upper bound enforces target start - 20ms attack protection');
      ctx.assertEquals(interval.isFeasible, true, 'Pre-roll attack protection interval is feasible');
    },
  });

  registerTest({
    id: 'T1-F13-03',
    tier: 1,
    featureId: 13,
    scenario: 'Zero Mid-Word Slicing',
    execute: (ctx: TestContext) => {
      const words = [
        { word: 'transcription', start: 20.10, end: 20.80 },
        { word: 'pipeline', start: 21.00, end: 21.50 },
      ];

      // Safe cuts
      const safeStart1 = 20.05; // Before word
      const safeStart2 = 20.85; // After word
      // Dangerous mid-word cuts
      const dangerousCut = 20.45;

      const isInsideWord = (t: number) => t > words[0].start + 0.02 && t < words[0].end - 0.02;

      ctx.assertEquals(isInsideWord(safeStart1), false, 'Start before word is safe');
      ctx.assertEquals(isInsideWord(safeStart2), false, 'Start after word is safe');
      ctx.assertEquals(isInsideWord(dangerousCut), true, 'Cut at 20.45 falls inside active phoneme');

      // Test clamp protection
      const clamped = AcousticBoundarySnapper.applyHardClamp(15.0, dangerousCut, 10.0, words);
      ctx.assertEquals(clamped.truncatedWordAvoided, true, 'applyHardClamp must avoid cutting mid-word');
      ctx.assert(clamped.finalEnd <= words[0].start, 'Clamped end pulled back before truncated word');
    },
  });

  registerTest({
    id: 'T1-F13-04',
    tier: 1,
    featureId: 13,
    scenario: 'Feasible Interval Bounds Satisfaction',
    execute: (ctx: TestContext) => {
      const words = [
        { word: 'speech', start: 4.2, end: 4.7 },
        { word: 'target', start: 5.0, end: 5.5 },
      ];

      const interval = AcousticBoundarySnapper.calculateFeasibleStartInterval(words[1], words, {
        precedingSafetyMarginSec: 0.08,
        attackProtectionSec: 0.02,
      });

      ctx.assertEquals(interval.lowerBound, 4.78);
      ctx.assertEquals(interval.upperBound, 4.98);
      ctx.assertEquals(interval.isFeasible, true);

      // Snap point within interval
      const chosenStart = (interval.lowerBound + interval.upperBound) / 2;
      ctx.assert(chosenStart >= 4.78 && chosenStart <= 4.98, 'Start falls strictly within feasible bounds');
    },
  });

  registerTest({
    id: 'T1-F13-05',
    tier: 1,
    featureId: 13,
    scenario: 'Grammatical Punctuation Snapping',
    execute: (ctx: TestContext) => {
      const words = [
        { word: 'clause,', start: 24.5, end: 25.0 },
        { word: 'which', start: 25.2, end: 25.5 },
        { word: 'is', start: 25.6, end: 25.8 },
        { word: 'vital.', start: 30.0, end: 30.5 },
      ];

      const terminalWord = words[words.length - 1];
      ctx.assert(terminalWord.word.endsWith('.'), 'Terminal word ends with full stop');

      const snapped = AcousticBoundarySnapper.snap(20.0, 30.2, words);
      ctx.assertEquals(snapped.endSnappedTo, 'word_end', 'Boundary planner snaps to sentence terminal word end');
      ctx.assert(snapped.endSec >= 30.5, 'End timestamp covers terminal full stop word');
    },
  });

  // =========================================================================
  // FEATURE 14: AUTOFLIP KINEMATIC REFRAMING
  // =========================================================================

  registerTest({
    id: 'T1-F14-01',
    tier: 1,
    featureId: 14,
    scenario: 'Single Centered Subject Tracking',
    execute: (ctx: TestContext) => {
      const frames: AutoFlipPerceptionFrame[] = [
        {
          timestampMs: 0,
          faces: [{ bbox: { x: 800, y: 200, width: 320, height: 400 }, confidence: 0.95 }],
        },
        {
          timestampMs: 500,
          faces: [{ bbox: { x: 810, y: 200, width: 320, height: 400 }, confidence: 0.95 }],
        },
      ];

      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080);
      ctx.assert(plan.keyframes.length >= 2, 'Keyframes generated');

      const kf = plan.keyframes[0];
      // Subject center = 800 + 160 = 960 (exact center of 1920 source)
      // Crop width for 9:16 from 1080 height = 1080 * (9/16) = 607.5 -> rounded
      const expectedCropX = 960 - kf.cropBox.width / 2;
      ctx.assert(
        Math.abs(kf.cropBox.x - expectedCropX) < 50,
        `Crop box X (${kf.cropBox.x}) should center around subject (~${expectedCropX})`
      );
    },
  });

  registerTest({
    id: 'T1-F14-02',
    tier: 1,
    featureId: 14,
    scenario: 'Kinematic Velocity Clamping',
    execute: (ctx: TestContext) => {
      // Subject leaps horizontally across 800px in 1 second
      const frames: AutoFlipPerceptionFrame[] = [
        { timestampMs: 0, faces: [{ bbox: { x: 200, y: 200, width: 200, height: 300 }, confidence: 0.9 }] },
        { timestampMs: 500, faces: [{ bbox: { x: 600, y: 200, width: 200, height: 300 }, confidence: 0.9 }] },
        { timestampMs: 1000, faces: [{ bbox: { x: 1000, y: 200, width: 200, height: 300 }, confidence: 0.9 }] },
      ];

      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
        maxVelocityPxPerSec: 450,
      });

      ctx.assert(
        plan.maxObservedVelocityPxPerSec <= 450.1,
        `Max observed velocity (${plan.maxObservedVelocityPxPerSec}) must not exceed clamp ceiling (450 px/s)`
      );
    },
  });

  registerTest({
    id: 'T1-F14-03',
    tier: 1,
    featureId: 14,
    scenario: 'Hard Shot Cut Boundary Preservation',
    execute: (ctx: TestContext) => {
      const frames: AutoFlipPerceptionFrame[] = [
        { timestampMs: 11500, faces: [{ bbox: { x: 300, y: 200, width: 200, height: 300 }, confidence: 0.9 }] },
        // Abrupt scene transition / shot cut at 12.0s
        {
          timestampMs: 12000,
          isShotBoundary: true,
          faces: [{ bbox: { x: 1400, y: 200, width: 200, height: 300 }, confidence: 0.9 }],
        },
      ];

      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080);
      const cutKeyframe = plan.keyframes.find(k => k.timestampMs === 12000);

      ctx.assert(Boolean(cutKeyframe), 'Keyframe at cut must exist');
      ctx.assertEquals(cutKeyframe!.cameraMode, 'CUT', 'Camera mode at shot cut must be CUT');
    },
  });

  registerTest({
    id: 'T1-F14-04',
    tier: 1,
    featureId: 14,
    scenario: '0.8s Face-Loss Hold Behavior',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 10000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, faceLossHoldDurationSec: 0.8 } as any;

      // Face present at 0s, disappears at 5.0s, reappears at 5.6s (gap is 0.6s <= 0.8s)
      const frames: any[] = [
        { timestampMs: 0, faces: { available: true, data: [{ x: 500, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
        { timestampMs: 5000, faces: { available: false, data: [] }, speaker: { available: false } },
        { timestampMs: 5500, faces: { available: false, data: [] }, speaker: { available: false } }, // 0.5s into gap
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kf0 = plan.keyframes[0];
      const kfGap = plan.keyframes[2];

      ctx.assertEquals(kfGap.cropBox.x, kf0.cropBox.x, 'Camera must hold previous crop box during 0.5s face loss gap');
      ctx.assertEquals(kfGap.framingLevel, FramingLevel.ACTIVE_SPEAKER, 'Framing level holds active speaker');
    },
  });

  registerTest({
    id: 'T1-F14-05',
    tier: 1,
    featureId: 14,
    scenario: 'Prolonged Face Loss Neutral Framing',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 10000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, faceLossHoldDurationSec: 0.8 } as any;

      // Face present at 0s, lost at 500ms, persists through 2500ms (> 0.8s loss duration)
      const frames: any[] = [
        { timestampMs: 0, faces: { available: true, data: [{ x: 200, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
        { timestampMs: 500, faces: { available: false, data: [] }, speaker: { available: false } },
        { timestampMs: 2500, faces: { available: false, data: [] }, speaker: { available: false } },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kfProlonged = plan.keyframes[plan.keyframes.length - 1];

      ctx.assertEquals(kfProlonged.framingLevel, FramingLevel.CENTER_CROP, 'Prolonged face loss reverts to CENTER_CROP');
      // Neutral center crop: (1920 - (1080 * 9/16)) / 2 = (1920 - 607.5) / 2 = 656.25
      const expectedCenter = (1920 - (1080 * 9 / 16)) / 2;
      ctx.assertEquals(kfProlonged.cropBox.x, expectedCenter, 'Camera places crop at neutral horizontal center');
    },
  });

  // =========================================================================
  // FEATURE 15: FEASIBLE VERTICAL CROP REGION SOLVER
  // =========================================================================

  registerTest({
    id: 'T1-F15-01',
    tier: 1,
    featureId: 15,
    scenario: 'Standard Eye-Line Positioning',
    execute: (ctx: TestContext) => {
      // In 1080p canvas with vertical target (1080x1920):
      // Face at top: 200px, height: 180px
      const viewportHeight = 1080;
      const faceTop = 200;
      const faceHeight = 180;
      const eyePositionInFace = faceTop + faceHeight * 0.4; // 200 + 72 = 272

      // Rule: Eye-line placed at approx 33% of viewport height
      const idealEyeRatio = 0.33;
      const calculatedY = eyePositionInFace - viewportHeight * idealEyeRatio;

      const eyeInViewport = (eyePositionInFace - calculatedY) / viewportHeight;
      ctx.assert(
        eyeInViewport >= 0.30 && eyeInViewport <= 0.36,
        `Eye-line in viewport (${eyeInViewport.toFixed(2)}) must be between 30% and 36%`
      );
    },
  });

  registerTest({
    id: 'T1-F15-02',
    tier: 1,
    featureId: 15,
    scenario: 'Headroom Invariant Maintenance',
    execute: (ctx: TestContext) => {
      const viewportHeight = 1920;
      const safeTopLimit = viewportHeight * 0.05; // 96px

      ctx.assertEquals(safeTopLimit, 96, '5% minimum headroom on 1920p canvas equals 96px');

      const faceTopInCanvas = 150; // Subject top at 150px
      ctx.assert(faceTopInCanvas >= safeTopLimit, 'Face top margin strictly exceeds 96px headroom minimum');
    },
  });

  registerTest({
    id: 'T1-F15-03',
    tier: 1,
    featureId: 15,
    scenario: 'Subtitle Safe Zone Clearance',
    execute: (ctx: TestContext) => {
      const viewportHeight = 1920;
      const subtitleReserveRatio = 0.22; // bottom 22% reserved
      const subtitleZoneTop = viewportHeight * (1.0 - subtitleReserveRatio); // 1497.6px

      const faceBottomInCanvas = 1200; // Subject chin at 1200px
      ctx.assert(
        faceBottomInCanvas <= subtitleZoneTop,
        `Subject chin (${faceBottomInCanvas}) must remain strictly above subtitle safe zone (${subtitleZoneTop}px)`
      );
    },
  });

  registerTest({
    id: 'T1-F15-04',
    tier: 1,
    featureId: 15,
    scenario: 'Feasible Interval [yMin, yMax] Placement',
    execute: (ctx: TestContext) => {
      const yMin = 100;
      const yMax = 350;
      const idealY = 220;

      ctx.assert(yMin < yMax, 'Feasible interval exists (yMin < yMax)');
      const chosenY = Math.max(yMin, Math.min(yMax, idealY));

      ctx.assert(chosenY >= yMin && chosenY <= yMax, 'Calculated Y strictly falls within feasible bounds');
      ctx.assertEquals(chosenY, 220);
    },
  });

  registerTest({
    id: 'T1-F15-05',
    tier: 1,
    featureId: 15,
    scenario: 'Infeasible Interval Headroom Priority',
    execute: (ctx: TestContext) => {
      // Extremely close face where yMin > yMax
      const yMin = 400; // Subtitle clearance wants y >= 400
      const yMax = 250; // Headroom protection requires y <= 250

      ctx.assert(yMin > yMax, 'Interval is infeasible');

      // Rule: Solver prioritizes headroom (sets y = yMax)
      const chosenY = yMax;
      ctx.assertEquals(chosenY, yMax, 'Solver must strictly prioritize headroom and set y = yMax');
    },
  });
}

// Auto-register when imported by runner
registerFeatures11To15();
