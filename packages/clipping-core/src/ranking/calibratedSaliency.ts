/**
 * calibratedSaliency.ts
 *
 * Pure zero-I/O CPU scorer using Colab-trained Ridge weights
 * fitted on the official QVHighlights train/val split (5-fold GroupKFold by video ID).
 * 0 MB extra runtime RAM, zero ML dependencies, < 1 microsecond per candidate.
 */

export interface CalibratedSaliencyFeatures {
  rel_start: number;
  rel_end: number;
  rel_dur: number;
  dur_sec: number;
  in_first_20pct: number;
  in_mid_body: number;
  in_last_20pct: number;
  query_len: number;
  content_word_ratio: number;
  hook_density: number;
  action_density: number;
  emotion_density: number;
  has_number: number;
  window_count: number;
  is_primary_window: number;
  saliency_variance: number;
}

const CALIBRATED_RIDGE = {
  alpha: 200.0,
  cvRmseGroupKFold5: 0.1627,
  valRmse: 0.1601,
  valSpearman: 0.4192,
  valNdcgAt3: 0.9811,
  cols: [
    'rel_start', 'rel_end', 'rel_dur', 'dur_sec',
    'in_first_20pct', 'in_mid_body', 'in_last_20pct',
    'query_len', 'content_word_ratio', 'hook_density',
    'action_density', 'emotion_density', 'has_number',
    'window_count', 'is_primary_window', 'saliency_variance',
  ] as const,
  mean: [
    0.416596, 0.584352, 0.167756, 25.083652,
    0.296259, 0.619464, 0.298602, 10.128095,
    0.695808, 0.01473, 0.033655, 0.004397,
    0.005467, 3.651566, 0.563774, 0.110369,
  ],
  std: [
    0.296277, 0.297445, 0.199049, 29.763327,
    0.456606, 0.485519, 0.457645, 3.913498,
    0.126232, 0.040637, 0.059152, 0.02685,
    0.07374, 4.179734, 0.495916, 0.057704,
  ],
  weights: [
    -0.006327, -0.001891, 0.006592, 0.005968,
    0.011595, -0.009802, -0.003117, 0.003252,
    0.003033, -0.002448, -0.003012, 0.000166,
    -0.003158, -0.003894, -0.009263, -0.078749,
  ],
  intercept: 0.696512,
};

/**
 * Predicts calibrated saliency score in [0, 1] using pure arithmetic.
 * Non-finite inputs safely fall back to the training mean for that feature.
 */
export function scoreCalibratedSaliency(features: Partial<CalibratedSaliencyFeatures>): number {
  let score = CALIBRATED_RIDGE.intercept;
  for (let i = 0; i < CALIBRATED_RIDGE.cols.length; i++) {
    const key = CALIBRATED_RIDGE.cols[i];
    const raw = features[key];
    const val = typeof raw === 'number' && Number.isFinite(raw) ? raw : CALIBRATED_RIDGE.mean[i];
    score += ((val - CALIBRATED_RIDGE.mean[i]) / CALIBRATED_RIDGE.std[i]) * CALIBRATED_RIDGE.weights[i];
  }
  return Number(Math.max(0, Math.min(1, score)).toFixed(4));
}

export { CALIBRATED_RIDGE };
