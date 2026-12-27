import { AuditableEvaluation } from '../evaluation/types';
import { ClipCandidate } from '../candidates/types';
import { RankingProfile, RankingPlan, RenderJob } from './types';
import { RetentionPredictor } from './RetentionPredictor';
import { scoreCalibratedSaliency } from './calibratedSaliency';

interface ScoredCandidate {
  evaluation: AuditableEvaluation;
  compositeScore: number;
  mmrScore?: number;
}

export class ClipRankingEngine {
  /**
   * Pure, zero-I/O function producing the canonical RankingPlan.
   */
  static rank(
    evaluations: AuditableEvaluation[],
    profile: RankingProfile,
    requestedClips: number
  ): RankingPlan {
    
    // 1. Calculate raw composite scores based on profile weights
    let scoredCandidates: ScoredCandidate[] = evaluations
      .filter(e => e.judgeDecision.accept) // Only rank accepted clips
      .map(e => ({
        evaluation: e,
        compositeScore: this.calculateCompositeScore(e, profile)
      }));

    // 2. Deterministic Greedy Maximal Marginal Relevance (MMR)
    // Balances candidate quality against interval IoU, transcript-token overlap, and temporal proximity.
    const selected = this.selectWithMMR(scoredCandidates, profile, requestedClips);

    // 3. Final selection already ordered by greedy MMR
    const finalSelection = selected;

    // 5. Construct RenderPlan
    const renderJobs: RenderJob[] = finalSelection.map(sc => {
      const c = sc.evaluation.candidate;
      // If JudgeAgent recommended a boundary change that passed constraints in Step 6, use it.
      // Else use the original boundaries.
      const startMs = sc.evaluation.judgeDecision.recommendedBoundaryChanges?.newStartMs ?? c.startMs;
      const endMs = sc.evaluation.judgeDecision.recommendedBoundaryChanges?.newEndMs ?? c.endMs;
      const durationSec = Math.max(1, (endMs - startMs) / 1000);

      // Algorithmic retention prediction (normalizes ms or sec word tokens and rebases to clip start)
      const clipStartSec = startMs / 1000;
      const clipEndSec = endMs / 1000;
      const candidateWords = Array.isArray(c.words) ? c.words : [];
      const rawWords = candidateWords.map((w) => {
        const startSec = typeof w.startMs === 'number'
          ? w.startMs / 1000
          : (typeof w.start === 'number' ? w.start : 0);
        const endSec = typeof w.endMs === 'number'
          ? w.endMs / 1000
          : (typeof w.end === 'number' ? w.end : startSec);
        return {
          word: w.word || '',
          start: startSec,
          end: endSec,
        };
      });
      const minWordStart = rawWords.length > 0 ? Math.min(...rawWords.map(w => w.start)) : 0;
      const maxWordEnd = rawWords.length > 0 ? Math.max(...rawWords.map(w => w.end)) : 0;
      const shouldRebase =
        clipStartSec > 0 &&
        rawWords.length > 0 &&
        minWordStart >= clipStartSec - 0.5 &&
        (maxWordEnd > durationSec + 0.5 || clipStartSec >= 3.0) &&
        maxWordEnd <= clipEndSec + 1.0;

      const retention = RetentionPredictor.predictRetention({
        durationSec,
        words: rawWords.map((w) => ({
          word: w.word,
          start: Math.max(0, shouldRebase ? w.start - clipStartSec : w.start),
          end: Math.max(0, shouldRebase ? w.end - clipStartSec : w.end),
        })),
        initialHookScore: c.hook ?? 0.75,
      });

      const retentionRiskFlags: string[] = [];
      if (retention.hookDropoff3sPct < 60) {
        retentionRiskFlags.push('HIGH_3S_DROPOFF');
      }
      if (retention.viralityIndex < 50) {
        retentionRiskFlags.push('LOW_VIRALITY');
      }
      if (retention.criticalDropoffTimestamps.length >= 2) {
        retentionRiskFlags.push('CRITICAL_DROPOFFS');
      }

      const selectionRationale = retentionRiskFlags.length > 0
        ? `Ranked ${sc.compositeScore.toFixed(3)} with retention risks: ${retentionRiskFlags.join(', ')}`
        : `Ranked ${sc.compositeScore.toFixed(3)} (virality ${retention.viralityIndex}, 3s retention ${retention.hookDropoff3sPct}%)`;

      const calibratedSaliencyScore = scoreCalibratedSaliency({
        dur_sec: durationSec,
        ...(rawWords.length > 0 ? { query_len: rawWords.length } : {}),
        ...(typeof c.hook === 'number' && Number.isFinite(c.hook) ? { hook_density: Math.min(1, Math.max(0, c.hook * 0.05)) } : {}),
      });

      return {
        candidateId: c.candidateId,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        rankingScore: sc.compositeScore,
        calibratedSaliencyScore,
        viralityIndex: retention.viralityIndex,
        hookDropoff3sPct: retention.hookDropoff3sPct,
        retentionRiskFlags,
        selectionRationale,
      };
    });

    return {
      profileId: profile.id,
      profileVersion: profile.version,
      renderJobs
    };
  }

  private static calculateCompositeScore(e: AuditableEvaluation, profile: RankingProfile): number {
    const c = e.candidate;
    const w = profile.weights;

    // Re-normalize weights across only the signals that are actually present
    // instead of injecting hardcoded fallback scores.
    const signals: Array<[unknown, number]> = [
      [c.hook, w.hook],
      [c.storyCompleteness, w.story],
      [c.emotion, w.emotion],
      [c.visualInterest, w.visualInterest],
      [c.informationDensity, w.informationDensity],
      [c.topic, w.topicRelevance],
      [c.speakerContext, w.speakerQuality],
      [c.platformFit, w.platformFit],
      [c.novelty, w.novelty],
    ];

    let weightedSum = 0;
    let totalWeight = 0;
    for (const [value, weight] of signals) {
      if (typeof value === 'number' && Number.isFinite(value) && weight > 0) {
        weightedSum += value * weight;
        totalWeight += weight;
      }
    }

    const baseScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
    // Capped empirical audience-replay bonus (never penalizes clips when absent)
    const rawHeatmap = c.heatmapScore;
    const heatmapBonus =
      typeof rawHeatmap === 'number' && Number.isFinite(rawHeatmap) && rawHeatmap > 0
        ? Math.min(0.08, Math.max(0, rawHeatmap * 0.08))
        : 0;
    return baseScore + heatmapBonus;
  }

  private static compareDeterministic(a: ScoredCandidate, b: ScoredCandidate): number {
    const epsilon = 1e-6;
    const scoreDiff = b.compositeScore - a.compositeScore;
    if (Math.abs(scoreDiff) > epsilon) return scoreDiff;

    const confDiff = b.evaluation.judgeDecision.confidence - a.evaluation.judgeDecision.confidence;
    if (Math.abs(confDiff) > epsilon) return confDiff;

    return a.evaluation.candidate.startMs - b.evaluation.candidate.startMs;
  }

  private static computeIntervalIoU(
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number
  ): number {
    const interStart = Math.max(aStart, bStart);
    const interEnd = Math.min(aEnd, bEnd);
    const intersection = Math.max(0, interEnd - interStart);
    if (intersection <= 0) return 0;
    const union = Math.max(1, Math.max(aEnd, bEnd) - Math.min(aStart, bStart));
    return intersection / union;
  }

  private static extractTokenSet(candidate: ClipCandidate): Set<string> {
    const words = Array.isArray(candidate?.words) ? candidate.words : [];
    const tokens = new Set<string>();
    for (const w of words) {
      const clean = String(w?.word || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      if (clean.length >= 2) tokens.add(clean);
    }
    if (tokens.size === 0 && typeof candidate?.text === 'string') {
      for (const raw of candidate.text.split(/\s+/)) {
        const clean = raw.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        if (clean.length >= 2) tokens.add(clean);
      }
    }
    return tokens;
  }

  private static computeTokenJaccard(aTokens: Set<string>, bTokens: Set<string>): number {
    if (aTokens.size === 0 || bTokens.size === 0) return 0;
    let intersection = 0;
    for (const t of aTokens) {
      if (bTokens.has(t)) intersection++;
    }
    const union = aTokens.size + bTokens.size - intersection;
    return union > 0 ? intersection / union : 0;
  }

  private static selectWithMMR(
    candidates: ScoredCandidate[],
    profile: RankingProfile,
    requestedClips: number
  ): ScoredCandidate[] {
    if (candidates.length === 0 || requestedClips <= 0) return [];

    const pool = [...candidates].sort((a, b) => this.compareDeterministic(a, b));
    const tokenCache = new Map<string, Set<string>>();
    for (const item of pool) {
      tokenCache.set(item.evaluation.candidateId, this.extractTokenSet(item.evaluation.candidate));
    }

    const selected: ScoredCandidate[] = [];
    const remaining = [...pool];
    const timePenalty = profile.diversity?.timeDiversityPenalty ?? 0.3;
    const topicPenalty = profile.diversity?.topicDiversityPenalty ?? 0.3;

    while (selected.length < requestedClips && remaining.length > 0) {
      if (selected.length === 0) {
        selected.push(remaining.shift()!);
        continue;
      }

      let bestIdx = 0;
      let bestMmrScore = -Infinity;
      let bestItem: ScoredCandidate | null = null;

      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        const c1 = cand.evaluation.candidate;
        const c1Tokens = tokenCache.get(cand.evaluation.candidateId)!;

        let maxPenaltyFactor = 0;
        for (const chosen of selected) {
          const c2 = chosen.evaluation.candidate;
          const iou = this.computeIntervalIoU(c1.startMs, c1.endMs, c2.startMs, c2.endMs);
          const tokenSim = this.computeTokenJaccard(
            c1Tokens,
            tokenCache.get(chosen.evaluation.candidateId)!
          );
          const nearStart = Math.abs(c1.startMs - c2.startMs) < 30000 ? 1 : 0;

          const temporalSim = Math.max(iou, nearStart * 0.5);
          const combinedPenalty = Math.min(
            0.95,
            temporalSim * timePenalty + tokenSim * topicPenalty
          );
          if (combinedPenalty > maxPenaltyFactor) {
            maxPenaltyFactor = combinedPenalty;
          }
        }

        const mmrScore = cand.compositeScore * (1.0 - maxPenaltyFactor);
        const candidateWithMmr: ScoredCandidate = {
          ...cand,
          mmrScore,
        };

        if (
          mmrScore > bestMmrScore + 1e-6 ||
          (Math.abs(mmrScore - bestMmrScore) <= 1e-6 &&
            bestItem &&
            this.compareDeterministic(candidateWithMmr, bestItem) < 0)
        ) {
          bestMmrScore = mmrScore;
          bestIdx = i;
          bestItem = candidateWithMmr;
        }
      }

      selected.push(bestItem || remaining[bestIdx]);
      remaining.splice(bestIdx, 1);
    }

    return selected;
  }
}
