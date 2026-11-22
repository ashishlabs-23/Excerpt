import assert from 'assert';
import { CandidateGenerator } from '../candidates/CandidateGenerator';
import { ScoredSegment, CandidateConstraints } from '../candidates/types';
import { PipelineErrorCode } from '../errors/PipelineError';
import { AcousticBoundarySnapper } from '../candidates/AcousticBoundarySnapper';
import { AutoFlipKinematicEngine } from '../director/AutoFlipKinematicEngine';
import { ConversationalPingPongDirector } from '../director/ConversationalPingPongDirector';
import { PeakCutTeaserEngine } from '../candidates/PeakCutTeaserEngine';

console.log('🧪 Starting Excerpt Clipping-Core QA Verification Suite...');

const baseSegment: ScoredSegment = {
  startMs: 0,
  endMs: 10000,
  durationMs: 10000,
  hookStrength: 0.8,
  narrativeCompleteness: 0.8,
  emotionalPeak: 0.8,
  informationDensity: 0.8,
  curiosityGap: 0.8,
  visualInterest: 0.8,
  speakerDynamics: 0.8,
  topicCoherence: 0.8,
  standaloneComprehensibility: 0.8,
  ctaValueDensity: 0.8,
  totalScore: 0.8
};

const defaultConstraints: CandidateConstraints = {
  minDurationMs: 5000,
  maxDurationMs: 60000,
  acceptanceThreshold: 0.5,
  requestCount: 5
};

// Test 1: Pure Function Test
{
  const s = [{ ...baseSegment }];
  const out1 = CandidateGenerator.generate(s, defaultConstraints);
  const out2 = CandidateGenerator.generate(s, defaultConstraints);
  assert.strictEqual(out1.length, 1);
  assert.strictEqual(out1[0].startMs, out2[0].startMs);
  assert.strictEqual(out1[0].endMs, out2[0].endMs);
  console.log('  ✅ Test 1 Passed: Pure Function Invariant Verified');
}

// Test 2: Overlap Deduplication
{
  const segments = [
    { ...baseSegment, startMs: 0, endMs: 10000, totalScore: 0.9 },
    { ...baseSegment, startMs: 2000, endMs: 11000, totalScore: 0.7 },
    { ...baseSegment, startMs: 10000, endMs: 20000, totalScore: 0.8 },
    { ...baseSegment, startMs: 15000, endMs: 25000, totalScore: 0.85 }
  ];
  const results = CandidateGenerator.generate(segments, defaultConstraints);
  assert.strictEqual(results.length, 3);
  assert.strictEqual(results[0].startMs, 0);
  assert.strictEqual(results[1].startMs, 15000);
  assert.strictEqual(results[2].startMs, 10000);
  console.log('  ✅ Test 2 Passed: 60% Overlap Deduplication & Score Order Verified');
}

// Test 3: Zero Candidates Threshold Exception
{
  const segments = [
    { ...baseSegment, totalScore: 0.4 },
    { ...baseSegment, totalScore: 0.2 }
  ];
  let threw = false;
  try {
    CandidateGenerator.generate(segments, defaultConstraints);
  } catch (err: any) {
    threw = true;
    assert.strictEqual(err.code, PipelineErrorCode.NoViableCandidates);
  }
  assert.strictEqual(threw, true);
  console.log('  ✅ Test 3 Passed: Zero Candidates Throws NoViableCandidates Under Strict Mode');
}

// Test 4: Adaptive Threshold Relaxation Guard
{
  const segments = [
    { ...baseSegment, totalScore: 0.4 },
    { ...baseSegment, totalScore: 0.2 }
  ];
  const results = CandidateGenerator.generate(segments, { ...defaultConstraints, allowAdaptiveRelaxation: true });
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].confidence, 0.4);
  console.log('  ✅ Test 4 Passed: Adaptive Threshold Relaxation Preserves Continuity Without Error');
}

// Test 5: Multi-Modal Audio Peak Saliency Discovery
{
  const words = [
    { word: 'Why', start: 10.0, end: 10.3 },
    { word: 'does', start: 10.4, end: 10.6 },
    { word: 'nobody', start: 10.7, end: 11.0 },
    { word: 'know', start: 11.1, end: 11.3 },
    { word: 'the', start: 11.4, end: 11.5 },
    { word: 'secret', start: 11.6, end: 12.0 },
    { word: 'behind', start: 12.1, end: 12.4 },
    { word: 'this', start: 12.5, end: 12.7 },
    { word: 'crazy', start: 12.8, end: 13.2 },
    { word: 'mistake', start: 13.3, end: 13.8 },
    { word: 'that', start: 13.9, end: 14.1 },
    { word: 'destroys', start: 14.2, end: 14.7 },
    { word: 'everything', start: 14.8, end: 15.3 },
    { word: 'you', start: 15.4, end: 15.6 },
    { word: 'built?', start: 15.7, end: 16.2 },
    { word: 'Listen', start: 16.5, end: 16.9 },
    { word: 'closely', start: 17.0, end: 17.4 },
    { word: 'because', start: 17.5, end: 17.8 }
  ];
  const audioPeaks = [
    { timestamp: 12.0, score: 88.0 }
  ];
  const salient = CandidateGenerator.discoverSalientWindows(words, {
    windowDurationSec: 10.0,
    stepSec: 2.0,
    minWordsPerWindow: 5,
    audioPeaks
  });
  assert.ok(salient.length > 0);
  assert.ok(salient[0].audioPeakBoost > 0);
  console.log(`  ✅ Test 5 Passed: Multi-Modal PeakCut Audio Fusion Detected Boost: ${salient[0].audioPeakBoost} Saliency: ${salient[0].saliencyScore}`);
}

// Test 6: Acoustic Boundary Snapper Zero-Bleed
{
  const words = [
    { word: 'First', start: 1.0, end: 1.4 },
    { word: 'sentence.', start: 1.5, end: 2.0 },
    { word: 'Second', start: 2.8, end: 3.2 },
    { word: 'sentence.', start: 3.3, end: 3.8 }
  ];
  const snap = AcousticBoundarySnapper.snap(1.2, 2.2, words, [], {
    minDurationSec: 0.5,
    maxDurationSec: 10.0
  });
  assert.ok(snap.startSec <= 1.0);
  assert.ok(snap.endSec < 2.8); // Never bleed into second sentence
  console.log(`  ✅ Test 6 Passed: Acoustic Boundary Snapped cleanly to [${snap.startSec}s, ${snap.endSec}s] with Zero Bleed`);
}

// Test 7: AutoFlip Kinematic Reframing Engine (CVPR 2020)
{
  const frames = [
    { timestampMs: 0, faces: [{ bbox: { x: 200, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
    { timestampMs: 500, faces: [{ bbox: { x: 220, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
    { timestampMs: 1000, faces: [{ bbox: { x: 1400, y: 100, width: 100, height: 100 }, confidence: 0.9 }], isShotBoundary: true },
    { timestampMs: 1500, faces: [{ bbox: { x: 1420, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
  ];
  const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
    maxVelocityPxPerSec: 500,
  });
  assert.strictEqual(plan.shotCount, 2);
  assert.strictEqual(plan.keyframes[0].cameraMode, 'CUT');
  assert.strictEqual(plan.keyframes[2].cameraMode, 'CUT');
  for (const kf of plan.keyframes) {
    const speed = Math.hypot(kf.velocity.vx, kf.velocity.vy);
    assert.ok(speed <= 501.0, `Speed ${speed} exceeded limit 500`);
  }
  console.log(`  ✅ Test 7 Passed: AutoFlip Kinematic Reframing Verified (2 shots, max speed: ${plan.maxObservedVelocityPxPerSec} px/s)`);
}

// Test 8: Conversational Multi-Speaker Ping-Pong Director
{
  const turns = [
    { speakerId: 'host', startMs: 0, endMs: 1200 },
    { speakerId: 'guest', startMs: 1400, endMs: 2500 },
    { speakerId: 'host', startMs: 2700, endMs: 3800 },
    { speakerId: 'guest', startMs: 4000, endMs: 5000 },
  ];
  const tracks = [
    { speakerId: 'host', timestampMs: 0, bbox: { x: 300, y: 200, width: 200, height: 200 } },
    { speakerId: 'guest', timestampMs: 0, bbox: { x: 1200, y: 200, width: 200, height: 200 } },
  ];
  const result = ConversationalPingPongDirector.directConversation(turns, tracks, 5000, 1920, 1080);
  assert.ok(result.cuts.length >= 1);
  const hasSplit = result.cuts.some(c => c.layout === 'SPLIT_SCREEN_STACK');
  assert.strictEqual(hasSplit, true);
  assert.ok(result.splitScreenRatio > 0);
  console.log(`  ✅ Test 8 Passed: Conversational Ping-Pong Director Verified (Split-Screen Ratio: ${(result.splitScreenRatio * 100).toFixed(0)}%)`);
}

// Test 9: PeakCut Audio Saliency & Teaser Cold-Open Re-Sequencing
{
  const candidate = {
    candidateId: 'cand_test',
    startSec: 10.0,
    endSec: 40.0,
    initialScore: 0.85,
  };
  const words = [
    { word: 'Hello', start: 10.0, end: 10.5 },
    { word: 'welcome', start: 10.5, end: 11.0 },
    { word: 'This', start: 30.0, end: 30.3 },
    { word: 'is', start: 30.3, end: 30.5 },
    { word: 'the', start: 30.5, end: 30.7 },
    { word: 'insane', start: 30.7, end: 31.2 },
    { word: 'truth', start: 31.2, end: 31.8 },
    { word: 'now', start: 31.8, end: 32.2 },
  ];
  const loudness = [
    { timestampSec: 10.0, lufs: -22.0 },
    { timestampSec: 20.0, lufs: -20.0 },
    { timestampSec: 30.5, lufs: -10.0 },
    { timestampSec: 31.0, lufs: -9.5 },
    { timestampSec: 31.5, lufs: -11.0 },
    { timestampSec: 35.0, lufs: -22.0 },
  ];
  const plan = PeakCutTeaserEngine.buildTeaserPlan(candidate, words, loudness);
  assert.strictEqual(plan.hasTeaserHook, true);
  assert.strictEqual(plan.resequencedSegments.length, 2);
  assert.strictEqual(plan.resequencedSegments[0].role, 'TEASER_HOOK');
  assert.strictEqual(plan.resequencedSegments[1].role, 'NARRATIVE_SETUP');
  console.log(`  ✅ Test 9 Passed: PeakCut Teaser Cold-Open Re-Sequencing Verified (+${(plan.saliencyBoost * 100).toFixed(1)}% boost)`);
}

console.log('\n🎉 ALL QA TESTS PASSED CLEANLY (9/9 Invariants Verified)!');
