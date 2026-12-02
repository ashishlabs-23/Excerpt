import {
  ClipRankingEngine,
  STANDARD_PROFILE,
  getContentShapeDurationPolicy,
  CONTENT_SHAPE_DURATION_POLICIES,
  StrategyArena,
  createCorrelationId,
} from '../index';
import { AuditableEvaluation } from '../evaluation/types';

function makeEval(
  id: string,
  startMs: number,
  endMs: number,
  hook: number,
  text: string
): AuditableEvaluation {
  return {
    correlationId: createCorrelationId('corr-mmr'),
    candidateId: id,
    timestamp: '2026-12-02T00:00:00Z',
    candidate: {
      candidateId: id,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      hook,
      storyCompleteness: 0.8,
      emotion: 0.7,
      visualInterest: 0.7,
      topic: 0.8,
      speakerContext: 0.8,
      confidence: 0.9,
      evidence: [],
      boundaryHints: { start: '', end: '' },
      whySelected: [],
      text,
    } as any,
    debateTrail: { evaluations: [], compositeScore: hook },
    judgeDecision: {
      finalScore: hook,
      confidence: 0.9,
      accept: true,
      fallbackUsed: false,
    },
  };
}

describe('Next-Level Clip Pipeline: MMR Ranking, Duration Policies & StrategyArena', () => {
  it('selects diverse candidates via greedy MMR using interval IoU and transcript-token overlap', () => {
    const evals = [
      makeEval('c1', 0, 30000, 0.95, 'building scalable ai video pipelines with deterministic validation'),
      // Near-duplicate of c1 (overlapping window + identical tokens)
      makeEval('c1_dup', 2000, 32000, 0.93, 'building scalable ai video pipelines with deterministic validation'),
      // Distinct topic starting at 18s (within 30s, but zero interval overlap with 90s+ and distinct tokens)
      makeEval('c2_distinct', 65000, 95000, 0.85, 'podcast audio loudness normalization and speaker diarization'),
    ];

    const plan = ClipRankingEngine.rank(evals, STANDARD_PROFILE, 2);
    expect(plan.renderJobs).toHaveLength(2);
    expect(plan.renderJobs.map((r) => r.candidateId)).toEqual(['c1', 'c2_distinct']);
  });

  it('supports content-shape duration policies beyond 60s and clamps by platform cap', () => {
    expect(CONTENT_SHAPE_DURATION_POLICIES.story.hardMaxSec).toBe(180);

    const shortsStory = getContentShapeDurationPolicy('story', 'shorts_180');
    expect(shortsStory.maxSec).toBe(90);
    expect(shortsStory.hardMaxSec).toBe(180);

    const tiktokStory = getContentShapeDurationPolicy('story', 'tiktok_60');
    expect(tiktokStory.maxSec).toBe(60);
    expect(tiktokStory.hardMaxSec).toBe(60);
  });

  it('StrategyArena rejects unsafe head-clipping crop strategies and selects safe fallback', () => {
    const result = StrategyArena.evaluateStrategies('1080-1920', [
      {
        id: 'active_speaker_track',
        subjectCoverage: 0.92,
        headroomSafety: 0.45, // fails MIN_HEADROOM_SAFETY (0.70)
        captionCollisionFree: 0.90,
        motionSmoothness: 0.85,
        continuityScore: 0.90,
      },
      {
        id: 'fit_letterbox',
        subjectCoverage: 1.0,
        headroomSafety: 1.0,
        captionCollisionFree: 1.0,
        motionSmoothness: 1.0,
        continuityScore: 1.0,
      },
    ]);

    expect(result.winningStrategy.id).toBe('fit_letterbox');
    expect(result.winningStrategy.passedSafetyGate).toBe(true);
    expect(result.constrained).toBe(true);
    expect(result.rankedStrategies[1].rejectionReasons[0]).toContain('HEADROOM_RISK');
  });

  it('never returns an unsafe winner when every candidate fails the safety gate', () => {
    const result = StrategyArena.evaluateStrategies('1080-1920', [
      {
        id: 'active_speaker_track',
        subjectCoverage: 0.40,
        headroomSafety: 0.40,
        captionCollisionFree: 0.40,
        motionSmoothness: 0.90,
        continuityScore: 0.90,
      },
      {
        id: 'split_stack',
        subjectCoverage: 0.60,
        headroomSafety: 0.60,
        captionCollisionFree: 0.60,
        motionSmoothness: 0.90,
        continuityScore: 0.90,
      },
    ]);

    expect(result.winningStrategy.id).toBe('fit_letterbox');
    expect(result.winningStrategy.passedSafetyGate).toBe(true);
    expect(result.winningStrategy.rejectionReasons).toContain('SAFE_FALLBACK_SELECTED');
    expect(result.constrained).toBe(true);
    expect(result.rankedStrategies.every(strategy => !strategy.passedSafetyGate)).toBe(true);
  });
});
