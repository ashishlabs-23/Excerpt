import {
  PeakCutTeaserEngine,
  MomentaryLoudnessPoint,
  WordToken,
  CandidateRegion,
} from '../candidates/PeakCutTeaserEngine';

describe('PeakCutTeaserEngine', () => {
  it('clusters momentary loudness spikes accurately per ITU-R BS.1770-4', () => {
    const points: MomentaryLoudnessPoint[] = [
      { timestampSec: 0.0, lufs: -24.0 },
      { timestampSec: 1.0, lufs: -22.0 },
      // Spike at 2.0s - 3.0s
      { timestampSec: 2.0, lufs: -14.0 },
      { timestampSec: 2.5, lufs: -12.0 },
      { timestampSec: 3.0, lufs: -13.5 },
      { timestampSec: 3.5, lufs: -22.0 },
      { timestampSec: 4.0, lufs: -25.0 },
    ];

    const spikes = PeakCutTeaserEngine.clusterLoudnessSpikes(points, -22.0);
    expect(spikes).toHaveLength(1);
    expect(spikes[0].startSec).toBe(2.0);
    expect(spikes[0].endSec).toBe(3.0);
    expect(spikes[0].peakLufs).toBe(-12.0);
    expect(spikes[0].score).toBeGreaterThan(0.5);
  });

  it('splices cold-open teaser hook at t=0 when late climax spike is found', () => {
    const candidate: CandidateRegion = {
      candidateId: 'cand_123',
      startSec: 10.0,
      endSec: 40.0,
      initialScore: 0.85,
    };

    const words: WordToken[] = [
      { word: 'Welcome', start: 10.0, end: 10.5 },
      { word: 'to', start: 10.5, end: 10.7 },
      { word: 'the', start: 10.7, end: 10.9 },
      { word: 'show', start: 10.9, end: 11.4 },
      // Climax words around 32.0s - 34.5s
      { word: 'This', start: 32.0, end: 32.3 },
      { word: 'is', start: 32.3, end: 32.5 },
      { word: 'the', start: 32.5, end: 32.7 },
      { word: 'insane', start: 32.7, end: 33.2 },
      { word: 'truth', start: 33.2, end: 33.8 },
      { word: 'ever', start: 33.8, end: 34.4 },
      { word: 'told', start: 34.4, end: 34.8 },
    ];

    const loudnessPoints: MomentaryLoudnessPoint[] = [
      { timestampSec: 10.0, lufs: -20.0 },
      { timestampSec: 20.0, lufs: -19.0 },
      // Climax spike
      { timestampSec: 32.5, lufs: -11.0 },
      { timestampSec: 33.0, lufs: -10.0 },
      { timestampSec: 33.5, lufs: -11.5 },
      { timestampSec: 34.0, lufs: -12.0 },
      { timestampSec: 35.0, lufs: -21.0 },
      { timestampSec: 40.0, lufs: -22.0 },
    ];

    const plan = PeakCutTeaserEngine.buildTeaserPlan(candidate, words, loudnessPoints);

    expect(plan.hasTeaserHook).toBe(true);
    expect(plan.resequencedSegments).toHaveLength(2);

    const teaserSeg = plan.resequencedSegments[0];
    expect(teaserSeg.role).toBe('TEASER_HOOK');
    expect(teaserSeg.timelineStartSec).toBe(0);
    expect(teaserSeg.sourceStartSec).toBeGreaterThanOrEqual(31.0);
    expect(teaserSeg.audioFadeInMs).toBe(50);
    expect(teaserSeg.audioFadeOutMs).toBe(50);

    const setupSeg = plan.resequencedSegments[1];
    expect(setupSeg.role).toBe('NARRATIVE_SETUP');
    expect(setupSeg.timelineStartSec).toBe(teaserSeg.durationSec);
    expect(setupSeg.sourceStartSec).toBe(candidate.startSec);
  });

  it('preserves clean linear narrative when no secondary climax is present', () => {
    const candidate: CandidateRegion = {
      candidateId: 'cand_flat',
      startSec: 0.0,
      endSec: 15.0,
      initialScore: 0.70,
    };

    const words: WordToken[] = [
      { word: 'Just', start: 0.0, end: 0.5 },
      { word: 'talking', start: 0.5, end: 1.0 },
      { word: 'calmly', start: 1.0, end: 1.8 },
    ];

    const points: MomentaryLoudnessPoint[] = [
      { timestampSec: 0.0, lufs: -22.0 },
      { timestampSec: 5.0, lufs: -22.5 },
      { timestampSec: 10.0, lufs: -23.0 },
      { timestampSec: 15.0, lufs: -22.0 },
    ];

    const plan = PeakCutTeaserEngine.buildTeaserPlan(candidate, words, points);

    expect(plan.hasTeaserHook).toBe(false);
    expect(plan.resequencedSegments).toHaveLength(1);
    expect(plan.resequencedSegments[0].role).toBe('NARRATIVE_SETUP');
    expect(plan.totalResequencedDurationSec).toBe(15.0);
  });
});
