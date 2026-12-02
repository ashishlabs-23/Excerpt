import { AuditableEvaluation } from '../evaluation/types';
import { RankingProfile, RankingPlan, RenderJob } from './types';
import { RetentionPredictor } from './RetentionPredictor';

interface ScoredCandidate {
  evaluation: AuditableEvaluation;
  compositeScore: number;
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

      // Algorithmic retention prediction (normalizes ms or sec word tokens)
      const candidateWords = Array.isArray(c.words) ? c.words : [];
      const retention = RetentionPredictor.predictRetention({
        durationSec,
        words: candidateWords.map((w) => {
          const startSec = typeof w.startMs === 'number'
            ? w.startMs / 1000
            : (typeof w.start === 'number' ? (w.start > 1000 && durationSec < 600 ? w.start / 1000 : w.start) : 0);
          const endSec = typeof w.endMs === 'number'
            ? w.endMs / 1000
            : (typeof w.end === 'number' ? (w.end > 1000 && durationSec < 600 ? w.end / 1000 : w.end) : startSec);
          return {
            word: w.word || '',
            start: Math.max(0, startSec),
            end: Math.max(0, endSec),
          };
        }),
        initialHookScore: c.hook ?? 0.75,
      });

      return {
        candidateId: c.candidateId,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        rankingScore: sc.compositeScore,
        viralityIndex: retention.viralityIndex,
        hookDropoff3sPct: retention.hookDropoff3sPct,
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
    
    // Fallbacks if specific agents didn't provide specific fields: map them logically from available candidate data
    const infoDensity = (c as any).informationDensity ?? 0.8;
    const platformFit = (c as any).platformFit ?? 0.7;
    const novelty = (c as any).novelty ?? 0.6;

    return (
      (c.hook * w.hook) +
      (c.storyCompleteness * w.story) +
      (c.emotion * w.emotion) +
      (c.visualInterest * w.visualInterest) +
      (infoDensity * w.informationDensity) +
      (c.topic * w.topicRelevance) +
      (c.speakerContext * w.speakerQuality) +
      (platformFit * w.platformFit) +
      (novelty * w.novelty)
    );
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

  private static extractTokenSet(candidate: any): Set<string> {
    const words = Array.isArray(candidate?.words) ? candidate.words : [];
    const tokens = new Set<string>();
    for (const w of words) {
      const clean = String(w?.word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (clean.length >= 2) tokens.add(clean);
    }
    if (tokens.size === 0 && typeof candidate?.text === 'string') {
      for (const raw of candidate.text.split(/\s+/)) {
        const clean = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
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
          compositeScore: mmrScore,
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
