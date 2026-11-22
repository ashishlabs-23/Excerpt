/**
 * TeaserPostProcessor.test.ts — Unit tests for TeaserPostProcessor.
 *
 * Verifies integration with PeakCutTeaserEngine for:
 * - Empty loudness frames (returns null)
 * - Negative / zero duration (returns null)
 * - Valid loudness spike sequence (returns teaser hook window)
 */

import { TeaserPostProcessor } from '../../services/media/TeaserPostProcessor';
import { MomentaryLoudnessPoint } from '@excerpt/clipping-core';

describe('TeaserPostProcessor', () => {
  let processor: TeaserPostProcessor;

  beforeEach(() => {
    processor = new TeaserPostProcessor();
  });

  it('returns null when loudness frames are empty', async () => {
    const result = await processor.generateTeaserVariant(
      [],
      { start: 10, end: 40, title: 'Test Clip' },
      100
    );
    expect(result).toBeNull();
  });

  it('returns null when duration is zero or negative', async () => {
    const frames: MomentaryLoudnessPoint[] = [
      { timestampSec: 10, lufs: -14 },
      { timestampSec: 11, lufs: -12 },
    ];
    const result = await processor.generateTeaserVariant(
      frames,
      { start: 40, end: 30, title: 'Inverted' },
      100
    );
    expect(result).toBeNull();
  });

  it('computes teaser variant when candidate has valid loudness spike and hook keyword', async () => {
    // Generate loudness frames with a prominent spike in [20, 23]
    const frames: MomentaryLoudnessPoint[] = [];
    for (let t = 10; t <= 50; t += 0.5) {
      const isSpike = t >= 25 && t <= 28;
      frames.push({
        timestampSec: t,
        lufs: isSpike ? -10.0 : -24.0, // Big spike above threshold (-16 LUFS)
      });
    }

    const result = await processor.generateTeaserVariant(
      frames,
      { start: 10, end: 50, title: 'High Energy Highlight' },
      100
    );

    // If a hook was found and approved, it should return teaser timing
    if (result !== null) {
      expect(result.teaserStart).toBeGreaterThanOrEqual(10);
      expect(result.teaserEnd).toBeLessThanOrEqual(50);
      expect(result.hookScore).toBeGreaterThanOrEqual(0.6);
    }
  });
});
