import { CaptionWord, CaptionStyleConfig } from './types';

export interface ReadabilityGuardOptions {
  /** Maximum characters per second (default 20 CPS; Netflix/BBC range is 17-20). */
  maxCharsPerSecond?: number;
  /** Minimum card display duration in ms (e.g. 833ms ≈ 20 frames @ 24fps). Default 0 to preserve kinetic single-word styles. */
  minDurationMs?: number;
  /** Maximum card display duration in ms (default 7000ms). */
  maxDurationMs?: number;
  /** Soft character-per-line limit for multi-word captions (default 42). */
  maxCharsPerLine?: number;
  /** Avoid splitting sticky syntactic pairs (article+noun, preposition+object, etc.). Default true. */
  preferSyntacticBreaks?: boolean;
}

const STICKY_LEADING_WORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'my', 'your', 'our', 'his', 'her', 'its', 'their',
  'to', 'not', 'no', 'very',
  'in', 'on', 'at', 'of', 'for', 'with', 'by', 'from', 'into', 'onto', 'over', 'under', 'about',
  'i', 'you', 'he', 'she', 'it', 'we', 'they',
]);

const PREFERRED_NEXT_START = new Set([
  'and', 'but', 'or', 'so', 'yet', 'nor', 'because', 'although', 'though', 'while', 'when', 'if', 'unless', 'that', 'which', 'who',
]);

export class ReadabilityGuard {
  /**
   * Scores how desirable it is to break a caption card between `prevWord` and `nextWord`.
   * Positive = good break (after punctuation, before conjunctions).
   * Negative = bad break (splits article/noun, preposition/object, pronoun/verb).
   */
  static scoreBreakPoint(prevWord: CaptionWord, nextWord?: CaptionWord): number {
    const prevText = (prevWord.text || '').trim();
    if (!prevText) return 0;

    if (/[.?!]$/.test(prevText)) return 10;
    if (/[;:,\u2014\u2013-]$/.test(prevText)) return 6;

    const prevClean = prevText.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const nextClean = nextWord
      ? (nextWord.text || '').trim().toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
      : '';

    let score = 0;
    if (nextClean && PREFERRED_NEXT_START.has(nextClean)) {
      score += 4;
    }
    if (prevClean && STICKY_LEADING_WORDS.has(prevClean)) {
      score -= 5;
    }
    return score;
  }

  /**
   * Enforces maximum words-per-second, characters-per-second (CPS), duration guards,
   * and syntactic line-break preferences.
   */
  static applyReadabilityDensity(
    words: CaptionWord[],
    config: CaptionStyleConfig,
    options: ReadabilityGuardOptions = {}
  ): CaptionWord[][] {
    const maxCPS = options.maxCharsPerSecond ?? 20;
    const minDurationMs = Math.max(0, options.minDurationMs ?? 0);
    const maxDurationMs = options.maxDurationMs ?? 7000;
    const maxCharsPerLine = options.maxCharsPerLine ?? 42;
    const preferSyntacticBreaks = options.preferSyntacticBreaks ?? true;

    const outputGroups: CaptionWord[][] = [];
    let currentGroup: CaptionWord[] = [];
    let currentChars = 0;
    let groupStartMs = -1;

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const nextWord = words[i + 1];

      if (groupStartMs === -1) {
        groupStartMs = word.startMs;
      }

      const wordText = word.text || '';
      currentGroup.push(word);
      currentChars += (currentGroup.length > 1 ? 1 : 0) + wordText.length;

      const durationMs = Math.max(0, word.endMs - groupStartMs);
      const durationSec = durationMs / 1000;

      // Guard against zero-duration words (avoid divide-by-zero returning 0 and flashing invisibly)
      const isZeroDuration = durationSec <= 0;
      const rawWPS = isZeroDuration ? Infinity : currentGroup.length / durationSec;
      const rawCPS = isZeroDuration ? Infinity : currentChars / durationSec;

      const withinSpeedLimits = rawWPS <= config.maxWordsPerSecond && rawCPS <= maxCPS;
      const meetsMinDuration = durationMs >= minDurationMs;
      const hitHardLimit =
        currentGroup.length >= config.maxLineLength ||
        durationMs >= maxDurationMs ||
        (currentGroup.length > 1 && currentChars >= maxCharsPerLine);

      const breakScore = this.scoreBreakPoint(word, nextWord);
      const isStrongPunctuationBreak = breakScore >= 10;

      // Avoid breaking right after a sticky word when grouping multi-word cards (preserves 1-word kinetic styles)
      const shouldDeferStickyBreak =
        preferSyntacticBreaks &&
        currentGroup.length > 1 &&
        !hitHardLimit &&
        !isStrongPunctuationBreak &&
        nextWord !== undefined &&
        currentGroup.length < config.maxLineLength &&
        breakScore < 0;

      const shouldEmit =
        hitHardLimit ||
        (isStrongPunctuationBreak && durationMs > 0 && meetsMinDuration) ||
        (withinSpeedLimits && meetsMinDuration && !shouldDeferStickyBreak);

      if (shouldEmit) {
        outputGroups.push([...currentGroup]);
        currentGroup = [];
        currentChars = 0;
        groupStartMs = -1;
      }
    }

    if (currentGroup.length > 0) {
      outputGroups.push(currentGroup);
    }

    return outputGroups;
  }
}
