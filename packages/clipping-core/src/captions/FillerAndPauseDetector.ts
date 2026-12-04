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
  pauseRanges: PauseRange[];
  keptWords: T[];
}

/**
 * Deterministically identifies language-aware filler words (um, uh, like, etc.)
 * and long inter-word pauses so transcript-driven editors can trim dead air.
 */
export function detectFillersAndPauses<T extends TimedWordToken>(
  words: T[],
  options: { language?: string; minPauseSec?: number } = {}
): FillerAndPauseAnalysis<T> {
  if (!Array.isArray(words) || words.length === 0) {
    return { fillerIndices: [], pauseRanges: [], keptWords: [] };
  }

  const policy = getLanguagePolicy(options.language);
  const minPauseSec =
    typeof options.minPauseSec === 'number' && options.minPauseSec > 0
      ? options.minPauseSec
      : 0.6;

  const singleFillers = new Set(
    policy.fillerWords
      .map(f => f.trim().toLowerCase())
      .filter(f => f.length > 0 && !f.includes(' '))
  );
  const phraseFillers = policy.fillerWords
    .map(f => f.trim().toLowerCase())
    .filter(f => f.includes(' '));

  const fillerSet = new Set<number>();
  const normalizedWords = words.map(w =>
    (w.word || '')
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
  );

  for (let i = 0; i < words.length; i++) {
    const token = normalizedWords[i];
    if (token && singleFillers.has(token)) {
      fillerSet.add(i);
      continue;
    }
    if (i + 1 < words.length && token && normalizedWords[i + 1]) {
      const bigram = `${token} ${normalizedWords[i + 1]}`;
      if (phraseFillers.includes(bigram)) {
        fillerSet.add(i);
        fillerSet.add(i + 1);
      }
    }
  }

  const pauseRanges: PauseRange[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const curEnd = Number(words[i].end);
    const nextStart = Number(words[i + 1].start);
    if (Number.isFinite(curEnd) && Number.isFinite(nextStart)) {
      const gap = nextStart - curEnd;
      if (gap >= minPauseSec) {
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

  return { fillerIndices, pauseRanges, keptWords };
}
