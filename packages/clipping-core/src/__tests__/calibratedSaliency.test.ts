import { scoreCalibratedSaliency, CALIBRATED_RIDGE } from '../ranking/calibratedSaliency';

describe('scoreCalibratedSaliency (Colab QVHighlights Track A)', () => {
  it('returns the intercept when given exact training-set mean features', () => {
    const meanInput: Record<string, number> = {};
    CALIBRATED_RIDGE.cols.forEach((col, i) => {
      meanInput[col] = CALIBRATED_RIDGE.mean[i];
    });
    expect(scoreCalibratedSaliency(meanInput)).toBeCloseTo(CALIBRATED_RIDGE.intercept, 4);
  });

  it('clamps output strictly to [0, 1] and handles missing/NaN fields safely', () => {
    expect(scoreCalibratedSaliency({})).toBeCloseTo(CALIBRATED_RIDGE.intercept, 4);
    expect(scoreCalibratedSaliency({ saliency_variance: Number.NaN })).toBeCloseTo(CALIBRATED_RIDGE.intercept, 4);

    const lowScore = scoreCalibratedSaliency({ saliency_variance: 10 });
    const highScore = scoreCalibratedSaliency({ saliency_variance: 0, in_first_20pct: 1 });
    expect(lowScore).toBeGreaterThanOrEqual(0);
    expect(lowScore).toBeLessThanOrEqual(1);
    expect(highScore).toBeGreaterThan(lowScore);
  });
});
