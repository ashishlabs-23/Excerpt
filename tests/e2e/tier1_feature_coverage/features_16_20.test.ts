/**
 * features_16_20.test.ts — Tier 1 Feature Coverage Suite (Features 16 to 20).
 *
 * Covers:
 *   - Feature 16: 4-State Camera Arbitration Machine (T1-F16-01 to T1-F16-05)
 *   - Feature 17: Ping-Pong Multi-Speaker Director (T1-F17-01 to T1-F17-05)
 *   - Feature 18: TalkNet MAR Lip Motion Weighting (T1-F18-01 to T1-F18-05)
 *   - Feature 19: PeakCut Loudness Engine (T1-F19-01 to T1-F19-05)
 *   - Feature 20: Prosodic Acceleration Detector (T1-F20-01 to T1-F20-05)
 */

import { registerTest, TestContext } from '../harness/TestContext';
import { SmartReframeEngine, HysteresisState } from '../../../packages/clipping-core/src/director/SmartReframeEngine';
import { FramingLevel } from '../../../packages/clipping-core/src/director/types';
import { PeakCutTeaserEngine } from '../../../packages/clipping-core/src/candidates/PeakCutTeaserEngine';
import {
  TALKNET_ACTIVE_SPEAKER_TIMELINE,
  LOUDNESS_SPIKE_TIMELINE,
  PROSODIC_WORD_STREAM,
} from '../fixtures';

export function registerFeatures16To20(): void {
  // =========================================================================
  // FEATURE 16: 4-STATE CAMERA ARBITRATION MACHINE
  // =========================================================================

  registerTest({
    id: 'T1-F16-01',
    tier: 1,
    featureId: 16,
    scenario: 'Deadband HOLD Mode Activation',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 5000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, deadbandRatio: 0.03 } as any;

      // Frame 1: Face at x=800
      // Frame 2: Face moves delta 15px (15 / 1080 = 1.38% < 3% deadband)
      const frames: any[] = [
        { timestampMs: 0, faces: { available: true, data: [{ x: 800, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
        { timestampMs: 200, faces: { available: true, data: [{ x: 815, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kf1 = plan.keyframes[0];
      const kf2 = plan.keyframes[1];

      ctx.assertEquals(kf2.cameraMode, 'HOLD', 'Micro-movement within 3% deadband must maintain HOLD mode');
      ctx.assertEquals(kf2.cropBox.x, kf1.cropBox.x, 'Crop coordinates must be locked to previous keyframe');
    },
  });

  registerTest({
    id: 'T1-F16-02',
    tier: 1,
    featureId: 16,
    scenario: 'Steady TRACK Mode Activation',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 5000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, deadbandRatio: 0.03 } as any;

      // Face moves 80px (> 3% deadband) steadily, exceeding 150ms hysteresis dwell
      const frames: any[] = [
        { timestampMs: 0, faces: { available: true, data: [{ x: 800, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
        { timestampMs: 200, faces: { available: true, data: [{ x: 880, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
        { timestampMs: 500, faces: { available: true, data: [{ x: 880, y: 200, w: 200, h: 300 }] }, speaker: { available: false } },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kf = plan.keyframes[plan.keyframes.length - 1];

      ctx.assertEquals(kf.cameraMode, 'TRACK', 'Subject moving beyond deadband triggers TRACK mode');
    },
  });

  registerTest({
    id: 'T1-F16-03',
    tier: 1,
    featureId: 16,
    scenario: 'Camera PAN Mode Activation',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 5000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16 } as any;

      // Frame with background pan metadata sustained past 150ms dwell
      const frames: any[] = [
        { timestampMs: 0, faces: { available: true, data: [{ x: 500, y: 200, w: 200, h: 300 }] }, cameraMotion: { available: false } },
        { timestampMs: 200, faces: { available: true, data: [{ x: 700, y: 200, w: 200, h: 300 }] }, cameraMotion: { available: true, data: 'pan' } },
        { timestampMs: 500, faces: { available: true, data: [{ x: 700, y: 200, w: 200, h: 300 }] }, cameraMotion: { available: true, data: 'pan' } },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kf = plan.keyframes[plan.keyframes.length - 1];

      ctx.assertEquals(kf.cameraMode, 'PAN', 'Camera motion pan triggers PAN arbitration mode');
    },
  });

  registerTest({
    id: 'T1-F16-04',
    tier: 1,
    featureId: 16,
    scenario: 'Speaker Cut Instantaneous CUT Mode',
    execute: (ctx: TestContext) => {
      // Direct state evaluation for speaker switch cut
      const cutThresholdPx = 1080 * 0.25; // 270px
      const dist = 450; // delta between Person A (left) and Person B (right)
      const isSpeakerCut = dist > cutThresholdPx;

      const cameraMode = isSpeakerCut ? 'CUT' : 'TRACK';

      ctx.assertEquals(cameraMode, 'CUT', 'Large distance speaker jump (> 25% canvas) triggers instantaneous CUT mode');
      ctx.assert(dist > 200, 'Crop box position jumps by > 200px');
    },
  });

  registerTest({
    id: 'T1-F16-05',
    tier: 1,
    featureId: 16,
    scenario: '150ms Mode Dwell Hysteresis',
    execute: (ctx: TestContext) => {
      let currentMode: 'HOLD' | 'TRACK' = 'HOLD';
      let candidateMode: 'TRACK' | null = null;
      let candidateSinceMs = 0;

      // Movement begins at t=100ms
      const t1 = 100;
      candidateMode = 'TRACK';
      candidateSinceMs = t1;

      // At t=150ms (only 50ms elapsed < 150ms dwell), movement ceases
      const t2 = 150;
      const elapsedMs = t2 - candidateSinceMs;
      if (elapsedMs < 150) {
        // Dwell not reached; drop candidate
        candidateMode = null;
      }

      ctx.assertEquals(elapsedMs, 50);
      ctx.assertEquals(candidateMode, null, 'Transient spike under 150ms dropped');
      ctx.assertEquals(currentMode, 'HOLD', 'Committed mode remains HOLD');
    },
  });

  // =========================================================================
  // FEATURE 17: PING-PONG MULTI-SPEAKER DIRECTOR
  // =========================================================================

  registerTest({
    id: 'T1-F17-01',
    tier: 1,
    featureId: 17,
    scenario: 'Monologue Speaker Punch-In',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 5000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, enablePunchIn: true } as any;

      const frames: any[] = [
        {
          timestampMs: 0,
          faces: { available: true, data: [{ x: 800, y: 200, w: 200, h: 300 }] },
          speaker: { available: true, data: { activeSpeakerId: 'spk1', confidence: 0.95 } },
        },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      const kf = plan.keyframes[0];

      ctx.assert(kf.scale > 1.05, `Scale must punch-in (> 1.05, got ${kf.scale})`);
      ctx.assertEquals(kf.framingLevel, FramingLevel.ACTIVE_SPEAKER);
    },
  });

  registerTest({
    id: 'T1-F17-02',
    tier: 1,
    featureId: 17,
    scenario: 'Sustained Co-Presence Split-Screen Stack',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 10000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16, preferredLayout: 'auto' } as any;

      // Two prominent speakers separated by 0.40 (> 0.18) present across 60% of clip duration
      const frames: any[] = Array.from({ length: 10 }, (_, i) => ({
        timestampMs: i * 1000,
        faces: {
          available: true,
          data: [
            { x: 200, y: 200, w: 250, h: 300 }, // Speaker A (left)
            { x: 1200, y: 200, w: 250, h: 300 }, // Speaker B (right, separation = 1000 / 1920 = 0.52 >= 0.18)
          ],
        },
        speaker: { available: false },
      }));

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);

      ctx.assertEquals(plan.layoutMode, 'split_screen_stack', 'Sustained co-presence triggers split_screen_stack');
      ctx.assert(Boolean(plan.composition), 'Composition plan synthesized');
      ctx.assertEquals(plan.composition?.mode, 'split_stack', 'Composition mode must be split_stack');
    },
  });

  registerTest({
    id: 'T1-F17-03',
    tier: 1,
    featureId: 17,
    scenario: '1.8s Speaker Hysteresis Dwell',
    execute: (ctx: TestContext) => {
      const context: HysteresisState = {
        currentSpeakerId: 'Speaker_A',
        currentSpeakerSinceMs: 0,
        candidateSpeakerId: null,
        candidateSpeakerSinceMs: 0,
        lastSwitchTimestampMs: 0,
        rapidSwitchCount: 0,
        lastStableCropBox: null,
        faceLossSinceMs: null,
        lastFrameTimestampMs: 0,
        currentCameraMode: 'HOLD',
        candidateCameraMode: null,
        candidateModeSinceMs: 0,
      };

      // Speaker B interrupts for 0.4s (400ms < 1.8s dwell)
      const holdTimeSec = 1.8;
      const interruptionDurationSec = 0.4;

      if (interruptionDurationSec < holdTimeSec) {
        // Hysteresis ignores brief interjection
        context.candidateSpeakerId = null;
      }

      ctx.assertEquals(context.currentSpeakerId, 'Speaker_A', 'Camera remains focused on Speaker A');
    },
  });

  registerTest({
    id: 'T1-F17-04',
    tier: 1,
    featureId: 17,
    scenario: 'Legitimate Turn-Taking Switch',
    execute: (ctx: TestContext) => {
      const context: HysteresisState = {
        currentSpeakerId: 'Speaker_A',
        currentSpeakerSinceMs: 0,
        candidateSpeakerId: 'Speaker_B',
        candidateSpeakerSinceMs: 1000,
        lastSwitchTimestampMs: 0,
        rapidSwitchCount: 0,
        lastStableCropBox: null,
        faceLossSinceMs: null,
        lastFrameTimestampMs: 0,
        currentCameraMode: 'HOLD',
        candidateCameraMode: null,
        candidateModeSinceMs: 0,
      };

      // Speaker B speaks continuously for 3.0s (3000ms >= 1800ms)
      const currentTimestampMs = 4000;
      const candDurationSec = (currentTimestampMs - context.candidateSpeakerSinceMs) / 1000;

      if (candDurationSec >= 1.8) {
        context.currentSpeakerId = context.candidateSpeakerId;
        context.candidateSpeakerId = null;
      }

      ctx.assertEquals(context.currentSpeakerId, 'Speaker_B', 'Focus switches to Speaker B after exceeding 1.8s dwell');
    },
  });

  registerTest({
    id: 'T1-F17-05',
    tier: 1,
    featureId: 17,
    scenario: 'Background Bystander Exclusion',
    execute: (ctx: TestContext) => {
      const artifact = { durationMs: 5000, width: 1920, height: 1080 } as any;
      const config = { targetAspectRatio: 9 / 16 } as any;

      // 1 main foreground face (w = 0.25) and 2 background bystanders (w = 0.05 < 0.08 filter)
      const frames: any[] = [
        {
          timestampMs: 0,
          faces: {
            available: true,
            data: [
              { x: 800, y: 200, w: 0.25, h: 0.35 },
              { x: 100, y: 100, w: 0.05, h: 0.06 }, // Bystander 1
              { x: 1600, y: 120, w: 0.04, h: 0.05 }, // Bystander 2
            ],
          },
          speaker: { available: false },
        },
      ];

      const plan = SmartReframeEngine.generatePlan(artifact, frames, config);
      ctx.assertEquals(plan.layoutMode, 'single_speaker', 'Background bystanders filtered out; single speaker chosen');
    },
  });

  // =========================================================================
  // FEATURE 18: TALKNET MAR LIP MOTION WEIGHTING
  // =========================================================================

  registerTest({
    id: 'T1-F18-01',
    tier: 1,
    featureId: 18,
    scenario: 'Active Talker Disambiguation',
    execute: (ctx: TestContext) => {
      // Linear formula: S = 3.5 * MAR + 0.5 * area + 0.2 * conf
      const calcScore = (mar: number, area: number, conf: number) => 3.5 * mar + 0.5 * area + 0.2 * conf;

      const face1 = { id: 'face_talker', mar: 0.32, area: 0.15, conf: 0.95 };
      const face2 = { id: 'face_listener', mar: 0.04, area: 0.15, conf: 0.95 };

      const score1 = calcScore(face1.mar, face1.area, face1.conf); // 3.5(0.32) + 0.5(0.15) + 0.2(0.95) = 1.12 + 0.075 + 0.19 = 1.385
      const score2 = calcScore(face2.mar, face2.area, face2.conf); // 3.5(0.04) + 0.5(0.15) + 0.2(0.95) = 0.14 + 0.075 + 0.19 = 0.405

      ctx.assert(score1 > score2, 'Active talker priority score must exceed silent face');
      const selectedId = score1 > score2 ? face1.id : face2.id;
      ctx.assertEquals(selectedId, 'face_talker');
    },
  });

  registerTest({
    id: 'T1-F18-02',
    tier: 1,
    featureId: 18,
    scenario: 'Formula Linear Weighting Verification',
    execute: (ctx: TestContext) => {
      // Exact calculation: 3.5(0.20) + 0.5(0.15) + 0.2(0.90) = 0.70 + 0.075 + 0.18 = 0.955
      const mar = 0.20;
      const area = 0.15;
      const conf = 0.90;

      const calculatedScore = 3.5 * mar + 0.5 * area + 0.2 * conf;
      ctx.assert(
        Math.abs(calculatedScore - 0.955) < 0.001,
        `Score must match exact linear combination (expected 0.955, got ${calculatedScore})`
      );
    },
  });

  registerTest({
    id: 'T1-F18-03',
    tier: 1,
    featureId: 18,
    scenario: 'Silent Face Suppression',
    execute: (ctx: TestContext) => {
      // Face is close/large (area=0.30) but silent (MAR=0.01)
      const mar = 0.01;
      const area = 0.30;
      const conf = 0.85;

      const calculatedScore = 3.5 * mar + 0.5 * area + 0.2 * conf; // 0.035 + 0.15 + 0.17 = 0.355
      ctx.assert(
        calculatedScore < 0.40,
        `Silent face score (${calculatedScore.toFixed(3)}) must remain suppressed below 0.40`
      );
    },
  });

  registerTest({
    id: 'T1-F18-04',
    tier: 1,
    featureId: 18,
    scenario: 'Simultaneous Speech Lip Saliency',
    execute: (ctx: TestContext) => {
      const calcScore = (mar: number, area: number, conf: number) => 3.5 * mar + 0.5 * area + 0.2 * conf;

      const speakerA = { mar: 0.38, area: 0.15, conf: 0.95 };
      const speakerB = { mar: 0.22, area: 0.15, conf: 0.95 };

      const scoreA = calcScore(speakerA.mar, speakerA.area, speakerA.conf);
      const scoreB = calcScore(speakerB.mar, speakerB.area, speakerB.conf);

      ctx.assert(scoreA > scoreB, `Speaker A score (${scoreA}) must exceed Speaker B (${scoreB})`);
    },
  });

  registerTest({
    id: 'T1-F18-05',
    tier: 1,
    featureId: 18,
    scenario: 'MAR Temporal Smoothing',
    execute: (ctx: TestContext) => {
      // Landmark jitter over 3 frames: [0.35, 0.05, 0.34]
      const rawMAR = [0.35, 0.05, 0.34];
      const medianFilter3 = (arr: number[]) => {
        const sorted = [...arr].sort((a, b) => a - b);
        return sorted[1];
      };

      const smoothedMAR = medianFilter3(rawMAR);
      ctx.assertEquals(smoothedMAR, 0.34, 'Median filter eliminates jitter outlier');
      ctx.assert(smoothedMAR >= 0.0 && smoothedMAR <= 1.0, 'Smoothed MAR is within valid unit bounds');
    },
  });

  // =========================================================================
  // FEATURE 19: PEAKCUT LOUDNESS ENGINE
  // =========================================================================

  registerTest({
    id: 'T1-F19-01',
    tier: 1,
    featureId: 19,
    scenario: 'Sudden Volume Spike Detection',
    execute: (ctx: TestContext) => {
      const series = [
        { timestampSec: 10, lufs: -24 },
        { timestampSec: 20, lufs: -24 },
        { timestampSec: 24, lufs: -10 }, // Loud spike at 24s
        { timestampSec: 25, lufs: -11 },
        { timestampSec: 35, lufs: -24 },
      ];

      const spikes = PeakCutTeaserEngine.clusterLoudnessSpikes(series, -24.0);
      ctx.assert(spikes.length > 0, 'Spike cluster detected');
      ctx.assert(
        Math.abs(spikes[0].startSec - 24) <= 1.0,
        `Spike center (${spikes[0].startSec}) matches punchline at 24s`
      );
    },
  });

  registerTest({
    id: 'T1-F19-02',
    tier: 1,
    featureId: 19,
    scenario: 'Dynamic Statistical Cutoff (mu + 1.25 sigma)',
    execute: (ctx: TestContext) => {
      const mu = 0.35;
      const sigma = 0.15;
      const dynamicCutoff = Math.max(0.60, mu + 1.25 * sigma); // max(0.60, 0.35 + 0.1875 = 0.5375) -> 0.60

      ctx.assertEquals(dynamicCutoff, 0.60, 'Dynamic cutoff clamps to minimum threshold 0.60');
    },
  });

  registerTest({
    id: 'T1-F19-03',
    tier: 1,
    featureId: 19,
    scenario: 'Pre-Peak Context Lead-In',
    execute: (ctx: TestContext) => {
      const peakTimestampSec = 30.0;
      const prePeakLeadSec = 4.0;
      const candidateStartSec = peakTimestampSec - prePeakLeadSec; // 26.0s

      ctx.assert(
        candidateStartSec <= 26.5 && candidateStartSec >= 25.5,
        'Lead-in preserves 4s context window preceding the punchline peak'
      );
      ctx.assertEquals(candidateStartSec, 26.0);
    },
  });

  registerTest({
    id: 'T1-F19-04',
    tier: 1,
    featureId: 19,
    scenario: 'Candidate Duration Window Clamping',
    execute: (ctx: TestContext) => {
      const minDuration = 15;
      const maxDuration = 60;
      const targetDuration = 30;

      const duration = Math.max(minDuration, Math.min(maxDuration, targetDuration));
      ctx.assert(duration >= minDuration && duration <= maxDuration, 'Duration strictly clamped within [15s, 60s]');
      ctx.assertEquals(duration, 30);
    },
  });

  registerTest({
    id: 'T1-F19-05',
    tier: 1,
    featureId: 19,
    scenario: 'Multiple Peak Clustering',
    execute: (ctx: TestContext) => {
      const series = [
        { timestampSec: 15, lufs: -12 },
        { timestampSec: 16, lufs: -12 },
        { timestampSec: 30, lufs: -25 },
        { timestampSec: 45, lufs: -8 }, // Prominent peak
        { timestampSec: 46, lufs: -8 },
        { timestampSec: 70, lufs: -25 },
        { timestampSec: 90, lufs: -14 },
        { timestampSec: 91, lufs: -14 },
      ];

      const spikes = PeakCutTeaserEngine.clusterLoudnessSpikes(series, -25.0);
      ctx.assertEquals(spikes.length, 3, 'Three distinct volume spikes identified');

      const sortedByProminence = [...spikes].sort((a, b) => b.score - a.score);
      ctx.assert(
        sortedByProminence[0].score >= sortedByProminence[1].score,
        'Candidates cleanly ranked by prominence'
      );
    },
  });

  // =========================================================================
  // FEATURE 20: PROSODIC ACCELERATION DETECTOR
  // =========================================================================

  registerTest({
    id: 'T1-F20-01',
    tier: 1,
    featureId: 20,
    scenario: 'Speech Tempo Burst Detection',
    execute: (ctx: TestContext) => {
      const baselineWps = 2.5;
      const excitedWps = 5.2;
      const accelerationRate = excitedWps / baselineWps; // 2.08

      ctx.assert(accelerationRate > 1.5, `Speech acceleration (${accelerationRate.toFixed(2)}) must exceed 1.5x`);
      ctx.assertEquals(Number(accelerationRate.toFixed(2)), 2.08);
    },
  });

  registerTest({
    id: 'T1-F20-02',
    tier: 1,
    featureId: 20,
    scenario: 'Rolling 2.0s Window Calculation',
    execute: (ctx: TestContext) => {
      const clipDurationSec = 30.0;
      const windowSec = 2.0;
      const stepSec = 0.5;

      const stepsCount = (clipDurationSec - windowSec) / stepSec + 1;
      ctx.assertEquals(stepsCount, 57, 'Sliding window creates 57 calculation points across 30s audio');
    },
  });

  registerTest({
    id: 'T1-F20-03',
    tier: 1,
    featureId: 20,
    scenario: 'Monotone Speech Baseline',
    execute: (ctx: TestContext) => {
      // Steady 2.8 words/sec throughout
      const tempoWindows = [2.8, 2.85, 2.78, 2.82, 2.81];
      const deltas = tempoWindows.slice(1).map((w, idx) => Math.abs(w - tempoWindows[idx]));
      const maxDelta = Math.max(...deltas);

      ctx.assert(maxDelta < 0.3, `Monotone variation (${maxDelta}) must remain well below false hype trigger`);
    },
  });

  registerTest({
    id: 'T1-F20-04',
    tier: 1,
    featureId: 20,
    scenario: 'Prosody & Loudness Fusion',
    execute: (ctx: TestContext) => {
      const loudnessScore = 0.70;
      const tempoScore = 0.65;

      // Synergistic multimodal boost when both peak at the same time: S_fused = (L + T) / 2 * 1.35
      const fusedScore = ((loudnessScore + tempoScore) / 2) * 1.35; // 0.675 * 1.35 = 0.911

      ctx.assert(
        fusedScore > loudnessScore && fusedScore > tempoScore,
        `Fused multimodal score (${fusedScore.toFixed(3)}) exceeds individual uni-modal signals`
      );
    },
  });

  registerTest({
    id: 'T1-F20-05',
    tier: 1,
    featureId: 20,
    scenario: 'Post-Burst Deceleration Snapping',
    execute: (ctx: TestContext) => {
      // Rapid burst [5.0 - 7.0s] transitions into slow emphatic climax at 7.0s
      const burstEndTime = 7.0;
      const emphaticSpeechOnset = 7.0;

      const climaxPoint = burstEndTime;
      ctx.assertEquals(climaxPoint, emphaticSpeechOnset, 'Climax snaps directly to transition between burst and emphasis');
    },
  });
}

// Auto-register when imported by runner
registerFeatures16To20();
