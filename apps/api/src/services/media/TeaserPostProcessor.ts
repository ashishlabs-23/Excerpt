/**
 * TeaserPostProcessor
 *
 * Integrates PeakCutTeaserEngine (ITU-R BS.1770-4 loudness + viral hook cold-open
 * re-sequencing) to generate teaser variant plans from loudness frames.
 *
 * Pure computation wrapper — no database calls, no I/O.
 */

import {
  PeakCutTeaserEngine,
  MomentaryLoudnessPoint,
  CandidateRegion,
  WordToken,
} from '@excerpt/clipping-core';

/** Alias kept for caller compatibility — mirrors MomentaryLoudnessPoint */
export type AudioPeakFrame = MomentaryLoudnessPoint;

export class TeaserPostProcessor {
  /**
   * Given loudness frames and a base clip plan, generate a teaser variant.
   * Returns null if no compelling teaser sequence found.
   */
  async generateTeaserVariant(
    loudnessFrames: AudioPeakFrame[],
    basePlan: { start: number; end: number; title: string },
    _sourceDuration: number
  ): Promise<{ teaserStart: number; teaserEnd: number; hookScore: number } | null> {
    try {
      const clipDuration = basePlan.end - basePlan.start;
      if (clipDuration <= 0 || loudnessFrames.length === 0) return null;

      // Build a CandidateRegion for the base clip
      const candidate: CandidateRegion = {
        candidateId: `teaser_${basePlan.start.toFixed(2)}_${basePlan.end.toFixed(2)}`,
        startSec: basePlan.start,
        endSec: basePlan.end,
        initialScore: 0.75,
      };

      // No words available from loudness-only path — provide empty array
      const words: WordToken[] = [];

      const plan = PeakCutTeaserEngine.buildTeaserPlan(candidate, words, loudnessFrames);

      if (!plan || !plan.hasTeaserHook || plan.resequencedSegments.length === 0) {
        return null;
      }

      // The first segment in a cold-open plan is TEASER_HOOK
      const hookSeg = plan.resequencedSegments.find((s) => s.role === 'TEASER_HOOK');
      if (!hookSeg) return null;

      const hookScore = plan.saliencyBoost > 0 ? Math.min(1.0, plan.saliencyBoost / 0.25) : 0.6;

      if (hookScore < 0.6) return null;

      return {
        teaserStart: hookSeg.sourceStartSec,
        teaserEnd: hookSeg.sourceEndSec,
        hookScore,
      };
    } catch {
      return null;
    }
  }
}
