import assert from 'assert';
import { CandidateGenerator } from '../candidates/CandidateGenerator';
import { ScoredSegment, CandidateConstraints } from '../candidates/types';
import { PipelineErrorCode } from '../errors/PipelineError';
import { AcousticBoundarySnapper } from '../candidates/AcousticBoundarySnapper';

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

console.log('\n🎉 ALL QA TESTS PASSED CLEANLY (6/6 Invariants Verified)!');
