import { buildOneSecondSignalTimeline } from '../candidates/SignalTimeline';
import { ClipRankingEngine } from '../ranking/ClipRankingEngine';
import { RankingProfile } from '../ranking/types';

describe('SignalTimeline & Audience Heatmap Bonus', () => {
  it('normalizes quiet audio streams per video and flags silence-to-spike payoffs', () => {
    const result = buildOneSecondSignalTimeline({
      durationSec: 6,
      audioEnergy: [
        { second: 0, energy: 0.05 },
        { second: 1, energy: 0.04 },
        { second: 2, energy: 0.2 }, // peak in a quiet podcast
        { second: 3, energy: 0.05 },
      ],
      sceneCutsSec: [2.1],
      heatmap: [{ startSec: 2, endSec: 2.9, value: 0.9 }],
    });

    expect(result.bins).toHaveLength(6);
    expect(result.bins[2].audio).toBe(1);
    expect(result.bins[2].payoffJump).toBe(true);
    expect(result.peakSeconds).toContain(2);
    expect(result.summaryText).toContain('silence_to_spike');
    expect(result.summaryText).toContain('replayed=1.00');
  });

  it('handles zero duration cleanly', () => {
    const result = buildOneSecondSignalTimeline({ durationSec: 0 });
    expect(result.bins).toHaveLength(0);
    expect(result.summaryText).toBe('');
  });

  it('applies a capped <= 0.08 YouTube heatmap bonus without penalizing clips lacking it', () => {
    const profile: RankingProfile = {
      id: 'test-profile',
      version: '1.0',
      description: 'Heatmap bonus test profile',
      weights: {
        hook: 1,
        story: 0,
        emotion: 0,
        visualInterest: 0,
        informationDensity: 0,
        topicRelevance: 0,
        speakerQuality: 0,
        platformFit: 0,
        novelty: 0,
      },
      diversity: { timeDiversityPenalty: 0.1, topicDiversityPenalty: 0.1 },
    };

    const makeEval = (id: string, startMs: number, heatmapScore?: number) => ({
      candidate: {
        candidateId: id,
        startMs,
        endMs: startMs + 20000,
        durationMs: 20000,
        hook: 0.7,
        storyCompleteness: 0.7,
        speakerContext: 0.7,
        emotion: 0.7,
        visualInterest: 0.7,
        topic: 0.7,
        heatmapScore,
        confidence: 0.8,
        evidence: [],
        boundaryHints: { start: 's', end: 'e' },
        whySelected: [],
      },
      judgeDecision: { accept: true, confidence: 0.9, reason: 'ok' },
    }) as any;

    const plan = ClipRankingEngine.rank(
      [makeEval('plain', 0), makeEval('replayed', 60000, 5.0)], // 5.0 clamped to 0.08 bonus
      profile,
      2
    );

    const replayed = plan.renderJobs.find(j => j.candidateId === 'replayed')!;
    const plain = plan.renderJobs.find(j => j.candidateId === 'plain')!;
    expect(plain.rankingScore).toBeCloseTo(0.7, 5);
    expect(replayed.rankingScore).toBeCloseTo(0.78, 5);
  });
});
