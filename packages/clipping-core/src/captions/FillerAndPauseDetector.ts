import { getLanguagePolicy } from './LanguagePolicy';

export interface TimedWordToken {
  word: string;
  start: number;
  end: number;
}

export interface PauseRange {
  start: number;
  end: number;
  durationSec: number;
}

export interface FillerAndPauseAnalysis<T extends TimedWordToken = TimedWordToken> {
  fillerIndices: number[];
  repetitionIndices?: number[];
  pauseRanges: PauseRange[];
  effectiveMinPauseSec?: number;
  keptWords: T[];
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Deterministically identifies language-aware filler words/phrases (arbitrary n-grams),
 * consecutive repeated-word stutters, and (optionally speaker-pace-adaptive) inter-word pauses.
 */
export function detectFillersAndPauses<T extends TimedWordToken>(
  words: T[],
  options: {
    language?: string;
    minPauseSec?: number;
    adaptivePause?: boolean;
    detectRepetitions?: boolean;
  } = {}
): FillerAndPauseAnalysis<T> {
  if (!Array.isArray(words) || words.length === 0) {
    return { fillerIndices: [], repetitionIndices: [], pauseRanges: [], effectiveMinPauseSec: 0.6, keptWords: [] };
  }

  const policy = getLanguagePolicy(options.language);
  const detectRepetitions = options.detectRepetitions ?? true;

  const singleFillers = new Set<string>();
  const phraseFillers = new Set<string>();
  let maxPhraseLen = 1;

  for (const raw of policy.fillerWords) {
    const cleaned = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const parts = cleaned.split(' ');
    if (parts.length === 1) {
      singleFillers.add(cleaned);
    } else {
      phraseFillers.add(cleaned);
      if (parts.length > maxPhraseLen) {
        maxPhraseLen = parts.length;
      }
    }
  }

  const fillerSet = new Set<number>();
  const repetitionIndices: number[] = [];
  const normalizedWords = words.map(w =>
    (w.word || '')
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
  );

  // 1. Greedy longest-match n-gram phrase fillers + single-word fillers
  for (let i = 0; i < words.length; i++) {
    if (fillerSet.has(i)) continue;
    const token = normalizedWords[i];
    if (!token) continue;

    let matchedPhrase = false;
    const maxLen = Math.min(maxPhraseLen, words.length - i);
    for (let len = maxLen; len >= 2; len--) {
      const candidateSlice = normalizedWords.slice(i, i + len);
      if (candidateSlice.some(t => !t)) continue;
      const phrase = candidateSlice.join(' ');
      if (phraseFillers.has(phrase)) {
        for (let k = 0; k < len; k++) {
          fillerSet.add(i + k);
        }
        i += len - 1;
        matchedPhrase = true;
        break;
      }
    }
    if (matchedPhrase) continue;

    if (singleFillers.has(token)) {
      fillerSet.add(i);
    }
  }

  // 2. Consecutive repeated-word stutter detection ("the the", "I I", "we we")
  if (detectRepetitions) {
    for (let i = 0; i < words.length - 1; i++) {
      if (fillerSet.has(i) || fillerSet.has(i + 1)) continue;
      const cur = normalizedWords[i];
      const next = normalizedWords[i + 1];
      if (!cur || cur !== next) continue;
      // Ignore pure numbers (e.g. "2020 2020") to reduce false positives
      if (/^\d+$/.test(cur)) continue;
      fillerSet.add(i);
      repetitionIndices.push(i);
    }
  }

  // 3. Inter-word pauses (fixed threshold by default, or speaker-pace-adaptive when requested)
  const rawGaps: number[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const curEnd = Number(words[i].end);
    const nextStart = Number(words[i + 1].start);
    if (Number.isFinite(curEnd) && Number.isFinite(nextStart)) {
      const gap = nextStart - curEnd;
      if (gap >= 0) rawGaps.push(gap);
    }
  }

  let effectiveMinPauseSec =
    typeof options.minPauseSec === 'number' && options.minPauseSec > 0
      ? options.minPauseSec
      : 0.6;

  if (options.adaptivePause && typeof options.minPauseSec !== 'number' && rawGaps.length >= 3) {
    const medianGap = computeMedian(rawGaps);
    // Clamp adaptive pause threshold to [0.35s, 1.5s] around 4x the speaker's median inter-word gap
    effectiveMinPauseSec = Number(Math.max(0.35, Math.min(1.5, medianGap * 4)).toFixed(3));
  }

  const pauseRanges: PauseRange[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const curEnd = Number(words[i].end);
    const nextStart = Number(words[i + 1].start);
    if (Number.isFinite(curEnd) && Number.isFinite(nextStart)) {
      const gap = nextStart - curEnd;
      if (gap >= effectiveMinPauseSec) {
        pauseRanges.push({
          start: curEnd,
          end: nextStart,
          durationSec: Number(gap.toFixed(3)),
        });
      }
    }
  }

  const fillerIndices = Array.from(fillerSet).sort((a, b) => a - b);
  const keptWords = words.filter((_, idx) => !fillerSet.has(idx));

  return { fillerIndices, repetitionIndices, pauseRanges, effectiveMinPauseSec, keptWords };
}
