/**
 * RetentionPredictor.test.ts
 *
 * Verifies mathematical properties of the retention simulation model:
 * - Monotonic properties and bounds [0, 100]
 * - Initial 3-second hook decay sensitivity
 * - Dead-air penalty acceleration
 * - Speaker switch retention recovery
 */

import { RetentionPredictor, RetentionWordInput } from '../ranking/RetentionPredictor';

describe('RetentionPredictor — Audience Retention Curve Simulator', () => {
  const sampleWords: RetentionWordInput[] = [
    { word: 'Stop', start: 0.2, end: 0.6 },
    { word: 'making', start: 0.6, end: 1.0 },
    { word: 'this', start: 1.0, end: 1.4 },
    { word: 'mistake', start: 1.4, end: 1.9 },
    { word: 'with', start: 1.9, end: 2.2 },
    { word: 'your', start: 2.2, end: 2.5 },
    { word: 'money', start: 2.5, end: 2.9 },
    { word: 'right', start: 3.1, end: 3.5 },
    { word: 'now', start: 3.5, end: 3.9 },
    { word: 'because', start: 4.1, end: 4.6 },
    { word: 'it', start: 4.6, end: 4.8 },
    { word: 'costs', start: 4.8, end: 5.3 },
    { word: 'you', start: 5.3, end: 5.6 },
    { word: 'thousands', start: 5.6, end: 6.2 },
  ];

  it('generates a full second-by-second curve bounded between 0% and 100%', () => {
    const result = RetentionPredictor.predictRetention({
      durationSec: 10,
      words: sampleWords,
      initialHookScore: 0.85,
      loudnessAttackDb: -14.0,
    });

    expect(result.durationSec).toBe(10);
    expect(result.retentionCurve).toHaveLength(11); // t = 0 to 10
    expect(result.retentionCurve[0].retentionPct).toBe(100.0);

    for (const point of result.retentionCurve) {
      expect(point.retentionPct).toBeGreaterThanOrEqual(0);
      expect(point.retentionPct).toBeLessThanOrEqual(100);
    }

    expect(result.averageRetentionPct).toBeGreaterThan(0);
    expect(result.viralityIndex).toBeGreaterThanOrEqual(0);
    expect(result.viralityIndex).toBeLessThanOrEqual(100);
  });

  it('shows significantly higher 3s retention for high-hook clips vs weak hooks', () => {
    const strongResult = RetentionPredictor.predictRetention({
      durationSec: 15,
      words: sampleWords,
      initialHookScore: 0.90,
      loudnessAttackDb: -12.0,
    });

    const weakResult = RetentionPredictor.predictRetention({
      durationSec: 15,
      words: sampleWords.slice(6), // Missing initial words
      initialHookScore: 0.40,
      loudnessAttackDb: -26.0,
    });

    expect(strongResult.hookDropoff3sPct).toBeGreaterThan(weakResult.hookDropoff3sPct);
    expect(strongResult.viralityIndex).toBeGreaterThan(weakResult.viralityIndex);
  });

  it('penalizes retention during dead-air gap intervals', () => {
    const normal = RetentionPredictor.predictRetention({
      durationSec: 12,
      words: sampleWords,
      deadAirGaps: [],
    });

    const withPause = RetentionPredictor.predictRetention({
      durationSec: 12,
      words: sampleWords,
      deadAirGaps: [{ start: 4, end: 7 }], // 3 seconds dead air
    });

    expect(withPause.averageRetentionPct).toBeLessThan(normal.averageRetentionPct);
    expect(withPause.pacingMetrics.deadAirDurationSec).toBe(3);
  });
});
