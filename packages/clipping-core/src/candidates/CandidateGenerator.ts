import { PipelineError, PipelineErrorCode } from '../errors/PipelineError';
import { CandidateConstraints, ClipCandidate, ScoredSegment } from './types';
import crypto from 'crypto';

export class CandidateGenerator {
  /**
   * Pure, zero-I/O function. 
   * Transforms ScoredSegments into deduplicated, boundary-checked ClipCandidates.
   * Throws NoViableCandidates if zero segments pass the threshold.
   */
  static generate(segments: ScoredSegment[], constraints: CandidateConstraints): ClipCandidate[] {
    // 1. Filter by hard constraints and threshold
    let viable = segments.filter(seg => 
      seg.durationMs >= constraints.minDurationMs &&
      seg.durationMs <= constraints.maxDurationMs &&
      seg.totalScore >= constraints.acceptanceThreshold
    );

    // 2. Adaptive Threshold Relaxation Guard:
    // If strict threshold produces 0 candidates and allowAdaptiveRelaxation is enabled,
    // adaptively relax acceptance threshold rather than throwing a catastrophic fatal error.
    if (viable.length === 0 && constraints.allowAdaptiveRelaxation) {
      const relaxedThreshold = Math.max(0.2, constraints.acceptanceThreshold * 0.6);
      viable = segments.filter(seg => 
        seg.durationMs >= constraints.minDurationMs &&
        seg.durationMs <= constraints.maxDurationMs &&
        seg.totalScore >= relaxedThreshold
      );

      // If still 0, relax duration bounds by 20% while keeping a minimum score floor
      if (viable.length === 0) {
        const relaxedMin = Math.max(5000, constraints.minDurationMs * 0.8);
        const relaxedMax = constraints.maxDurationMs * 1.25;
        const relaxedFloor = Math.max(0.1, relaxedThreshold * 0.5);
        viable = segments.filter(seg => 
          seg.durationMs >= relaxedMin &&
          seg.durationMs <= relaxedMax &&
          seg.totalScore >= relaxedFloor
        );
      }
    }

    // Zero-candidate terminal state (Invariant explicitly met)
    if (viable.length === 0) {
      throw new PipelineError(
        PipelineErrorCode.NoViableCandidates, 
        `0 candidates met the threshold of ${constraints.acceptanceThreshold} and duration bounds.`
      );
    }

    // 3. Sort by totalScore descending
    const sorted = [...viable].sort((a, b) => b.totalScore - a.totalScore);

    // 4. Deduplication
    const deduplicated: ScoredSegment[] = [];
    for (const current of sorted) {
      let isDuplicate = false;
      for (const retained of deduplicated) {
        if (this.calculateOverlapPercentage(current, retained) > 0.6) {
          isDuplicate = true;
          break;
        }
      }
      if (!isDuplicate) {
        deduplicated.push(current);
      }
    }

    // 5. Slice to requestCount
    const finalSelection = deduplicated.slice(0, constraints.requestCount);

    // 6. Map to ClipCandidate structure
    return finalSelection.map((seg, index) => ({
      candidateId: crypto
        .createHash('sha256')
        .update(`${seg.startMs}_${seg.endMs}_${index}`)
        .digest('hex')
        .substring(0, 16),
      startMs: seg.startMs,
      endMs: seg.endMs,
      durationMs: seg.durationMs,
      hook: seg.hookStrength,
      storyCompleteness: seg.narrativeCompleteness,
      speakerContext: seg.speakerDynamics,
      emotion: seg.emotionalPeak,
      visualInterest: seg.visualInterest,
      topic: seg.topicCoherence,
      confidence: seg.totalScore,
      evidence: [], // Populated later if needed
      boundaryHints: { start: 'cut_on_sentence', end: 'cut_on_breath' },
      whySelected: [
        `High total score of ${seg.totalScore.toFixed(2)}`,
        `Hook strength: ${seg.hookStrength.toFixed(2)}`
      ]
    }));
  }

  /**
   * Deterministic, zero-GPU Prosodic & Semantic Saliency Window Discovery.
   * Scans word-level transcripts for speech-rate acceleration (WPM bursts)
   * and high-impact curiosity hook triggers to pre-filter candidate regions.
   */
  static discoverSalientWindows(
    words: Array<{ word: string; start: number; end: number }>,
    options: {
      windowDurationSec?: number;
      stepSec?: number;
      minWordsPerWindow?: number;
      audioPeaks?: Array<{ timestamp: number; score: number }>;
    } = {}
  ): Array<{
    startSec: number;
    endSec: number;
    wordCount: number;
    wordsPerMinute: number;
    prosodicSurgeScore: number;
    hookKeywordCount: number;
    audioPeakBoost: number;
    saliencyScore: number;
  }> {
    if (!words || words.length === 0) return [];

    const sortedWords = [...words].sort((a, b) => a.start - b.start);
    const maxTime = sortedWords[sortedWords.length - 1].end;
    const totalSpan = Math.max(1.0, maxTime - sortedWords[0].start);
    const windowDur = Math.min(options.windowDurationSec ?? 30.0, totalSpan);
    const step = options.stepSec ?? 5.0;
    const minWords = options.minWordsPerWindow ?? 15;
    const audioPeaks = options.audioPeaks ?? [];

    // Calculate active speech duration (excluding dead-air gaps > 1.5s)
    let activeSpeechDuration = 0;
    for (let i = 0; i < sortedWords.length; i++) {
      const w = sortedWords[i];
      const wordDur = Math.max(0.05, w.end - w.start);
      activeSpeechDuration += wordDur;
      if (i > 0) {
        const gap = w.start - sortedWords[i - 1].end;
        if (gap > 0 && gap <= 1.5) {
          activeSpeechDuration += gap;
        }
      }
    }
    const safeActiveDuration = Math.max(1, activeSpeechDuration);
    const baselineWpm = (sortedWords.length / safeActiveDuration) * 60;

    const hookKeywords = new Set([
      'why', 'how', 'secret', 'never', 'always', 'mistake', 'truth', 'look',
      'listen', 'stop', 'reason', 'crazy', 'insane', 'proven', 'shocking',
      'imagine', 'nobody', 'everyone', 'biggest', 'worst', 'best', 'watch',
      // Contrast & curiosity triggers
      'but', 'however', 'instead', 'except', 'wrong', 'myth',
      'wait', 'warning', 'unbelievable', 'changed', 'discovered'
    ]);

    const boilerplatePhrases = [
      'subscribe', 'sponsored by', 'brought to you by', 'promo code', 'use code',
      'link in bio', 'link in description', 'description below', 'thanks for watching',
      'welcome back', 'hit the bell', 'like and subscribe', 'check out our sponsor',
      'discount code', 'merch', 'patreon'
    ];

    const results: Array<{
      startSec: number;
      endSec: number;
      wordCount: number;
      wordsPerMinute: number;
      prosodicSurgeScore: number;
      hookKeywordCount: number;
      audioPeakBoost: number;
      saliencyScore: number;
    }> = [];

    for (let t = sortedWords[0].start; t + windowDur <= maxTime + step; t += step) {
      const windowStart = t;
      const windowEnd = t + windowDur;

      const windowWords = sortedWords.filter(w => w.end > windowStart && w.start < windowEnd);
      if (windowWords.length < minWords) continue;

      const actualDuration = Math.max(1, windowWords[windowWords.length - 1].end - windowWords[0].start);
      const wpm = (windowWords.length / actualDuration) * 60;

      // Prosodic surge: speaking rate acceleration above conversational baseline
      const surgeRatio = baselineWpm > 0 ? (wpm - baselineWpm) / baselineWpm : 0;
      const prosodicSurgeScore = Math.min(1.0, Math.max(0.0, surgeRatio * 1.5 + 0.3));

      // Hook keyword, question, and numeric-claim triggers in opening clause
      let hookKeywordCount = 0;
      let questionBonus = 0;
      let numericClaimBonus = 0;
      const openingWords = windowWords.slice(0, 12);
      for (const w of openingWords) {
        const raw = w.word || '';
        const clean = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        if (hookKeywords.has(clean)) {
          hookKeywordCount++;
        }
        if (raw.includes('?')) {
          questionBonus = 0.25;
        }
        if (/\d/.test(raw) || raw.includes('%') || raw.includes('$')) {
          numericClaimBonus = 0.20;
        }
      }
      const hookKeywordScore = Math.min(1.0, hookKeywordCount * 0.30 + questionBonus + numericClaimBonus);

      // Boilerplate penalty for intro/outro/sponsor segments (word-boundary safe)
      const normalizedWindowText = ` ${windowWords.map(w => (w.word || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).filter(Boolean).join(' ')} `;
      const hasBoilerplate = boilerplatePhrases.some(phrase => normalizedWindowText.includes(` ${phrase} `));
      const boilerplatePenalty = hasBoilerplate ? 0.35 : 0;

      // Acoustic energy peak cross-correlation (PeakCut Multi-Modal Fusion)
      let maxPeakInWindow = 0;
      for (const peak of audioPeaks) {
        if (peak.timestamp >= windowStart && peak.timestamp <= windowEnd) {
          maxPeakInWindow = Math.max(maxPeakInWindow, peak.score);
        }
      }
      const audioPeakBoost = Math.min(1.0, maxPeakInWindow / 100);

      // Density score
      const densityScore = Math.min(1.0, windowWords.length / 80);

      // Saliency composite (40% prosodic surge, 30% hook triggers, 20% audio peak energy, 10% density) minus boilerplate penalty
      const saliencyScore = Number(Math.max(0, (
        prosodicSurgeScore * 0.40 +
        hookKeywordScore * 0.30 +
        audioPeakBoost * 0.20 +
        densityScore * 0.10
      ) - boilerplatePenalty).toFixed(3));

      results.push({
        startSec: Number(windowStart.toFixed(2)),
        endSec: Number(windowEnd.toFixed(2)),
        wordCount: windowWords.length,
        wordsPerMinute: Number(wpm.toFixed(1)),
        prosodicSurgeScore: Number(prosodicSurgeScore.toFixed(2)),
        hookKeywordCount,
        audioPeakBoost: Number(audioPeakBoost.toFixed(2)),
        saliencyScore,
      });
    }

    // Sort by saliency descending
    return results.sort((a, b) => b.saliencyScore - a.saliencyScore);
  }

  /**
   * Calculates symmetric temporal IoU overlap between segments A and B.
   */
  private static calculateOverlapPercentage(a: ScoredSegment, b: ScoredSegment): number {
    const overlapStart = Math.max(a.startMs, b.startMs);
    const overlapEnd = Math.min(a.endMs, b.endMs);
    
    if (overlapStart >= overlapEnd) return 0.0;
    
    const overlapDuration = overlapEnd - overlapStart;
    const aDur = Math.max(0, a.durationMs > 0 ? a.durationMs : a.endMs - a.startMs);
    const bDur = Math.max(0, b.durationMs > 0 ? b.durationMs : b.endMs - b.startMs);
    const union = aDur + bDur - overlapDuration;
    if (union <= 0) return 0.0;
    return overlapDuration / union;
  }
}
