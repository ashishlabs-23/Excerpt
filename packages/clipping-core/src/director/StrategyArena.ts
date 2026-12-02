import { FormatProfileId, getFormatProfile } from '../contracts/RenderPlan';

export type FramingStrategyId =
  | 'hold'
  | 'active_speaker_track'
  | 'split_stack'
  | 'fit_letterbox'
  | 'ambient_blur';

export interface StrategyCandidateInput {
  id: FramingStrategyId;
  subjectCoverage: number;      // 0..1
  headroomSafety: number;       // 0..1 (1 = zero forehead/chin clipping)
  captionCollisionFree: number; // 0..1 (1 = zero overlap with speaker/safe zone)
  motionSmoothness: number;     // 0..1 (1 = low velocity/jerk)
  continuityScore: number;      // 0..1 (1 = minimal identity switches)
}

export interface StrategyScoreBreakdown {
  id: FramingStrategyId;
  weightedScore: number;
  passedSafetyGate: boolean;
  rejectionReasons: string[];
  metrics: StrategyCandidateInput;
}

export interface StrategyArenaResult {
  formatProfile: FormatProfileId;
  winningStrategy: StrategyScoreBreakdown;
  rankedStrategies: StrategyScoreBreakdown[];
  constrained: boolean;
}

const MIN_SUBJECT_COVERAGE = 0.65;
const MIN_HEADROOM_SAFETY = 0.70;
const MIN_CAPTION_CLEARANCE = 0.75;

/**
 * Pure, zero-I/O pre-render strategy arena.
 * Scores a bounded set of candidate framing strategies before FFmpeg runs
 * so only the best safe composition is rendered.
 */
export class StrategyArena {
  static evaluateStrategies(
    formatProfile: FormatProfileId,
    candidates: StrategyCandidateInput[]
  ): StrategyArenaResult {
    const scored: StrategyScoreBreakdown[] = candidates.map((c) => {
      const rejectionReasons: string[] = [];
      if (c.subjectCoverage < MIN_SUBJECT_COVERAGE) {
        rejectionReasons.push(`LOW_SUBJECT_COVERAGE:${c.subjectCoverage.toFixed(2)}`);
      }
      if (c.headroomSafety < MIN_HEADROOM_SAFETY) {
        rejectionReasons.push(`HEADROOM_RISK:${c.headroomSafety.toFixed(2)}`);
      }
      if (c.captionCollisionFree < MIN_CAPTION_CLEARANCE) {
        rejectionReasons.push(`CAPTION_COLLISION:${c.captionCollisionFree.toFixed(2)}`);
      }

      const weightedScore = Number(
        (
          c.subjectCoverage * 0.30 +
          c.headroomSafety * 0.25 +
          c.captionCollisionFree * 0.20 +
          c.motionSmoothness * 0.15 +
          c.continuityScore * 0.10
        ).toFixed(4)
      );

      return {
        id: c.id,
        weightedScore,
        passedSafetyGate: rejectionReasons.length === 0,
        rejectionReasons,
        metrics: c,
      };
    });

    // Prefer strategies that pass all hard safety gates, then sort descending by weightedScore
    scored.sort((a, b) => {
      if (a.passedSafetyGate !== b.passedSafetyGate) {
        return a.passedSafetyGate ? -1 : 1;
      }
      return b.weightedScore - a.weightedScore;
    });

    const safeWinner = scored.find((s) => s.passedSafetyGate);
    const fallbackId: FramingStrategyId = getFormatProfile(formatProfile).fallbackCropMode === 'fit_blur'
      ? 'ambient_blur'
      : getFormatProfile(formatProfile).fallbackCropMode === 'fit_letterbox'
        ? 'fit_letterbox'
        : 'hold';
    const fallback: StrategyScoreBreakdown = {
      id: fallbackId,
      weightedScore: 0.75,
      passedSafetyGate: true,
      rejectionReasons: ['SAFE_FALLBACK_SELECTED'],
      metrics: {
        id: fallbackId,
        subjectCoverage: 1,
        headroomSafety: 1,
        captionCollisionFree: 1,
        motionSmoothness: 1,
        continuityScore: 1,
      },
    };
    const winningStrategy = safeWinner ?? fallback;

    return {
      formatProfile,
      winningStrategy,
      rankedStrategies: scored,
      constrained: !safeWinner || winningStrategy.id === 'fit_letterbox' || winningStrategy.id === 'ambient_blur',
    };
  }
}
