import { ClipCandidate } from '../candidates/types';
import { AuditableEvaluation } from '../evaluation/types';

export interface MomentQuery {
  rawPrompt?: string;
  topicKeywords: string[];
  speakerFilter?: string;
  targetDurationSec?: number;
  minDurationSec?: number;
  maxDurationSec?: number;
}

export interface MomentMatchResult {
  candidateId: string;
  relevanceScore: number;
  matchedKeywords: string[];
  speakerMatched: boolean;
  durationMatched: boolean;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'about', 'find', 'show', 'make', 'get', 'clip', 'clips',
  'moment', 'moments', 'where', 'when', 'how', 'why', 'what', 'which', 'that',
  'this', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has',
  'had', 'do', 'does', 'did', 'me', 'my', 'our', 'their', 'they', 'he', 'she',
  'it', 'we', 'you', 'seconds', 'second', 'sec', 'minute', 'minutes', 'min',
]);

/**
 * Parses a natural-language clip request (e.g. "find the moment where the guest
 * explains pricing under 45 seconds") into deterministic query constraints.
 */
export function parseMomentPrompt(prompt?: string | null): MomentQuery {
  const raw = (prompt || '').trim();
  if (!raw) {
    return { topicKeywords: [] };
  }

  let targetDurationSec: number | undefined;
  let maxDurationSec: number | undefined;
  const durUnderMatch = raw.match(/\b(?:under|max|less than|<=?)\s*(\d{1,3})\s*(?:s|sec|secs|seconds|m|min|minutes)\b/i);
  if (durUnderMatch) {
    const val = Number(durUnderMatch[1]);
    maxDurationSec = /m/i.test(durUnderMatch[0].replace(durUnderMatch[1], '')) ? val * 60 : val;
  } else {
    const durExactMatch = raw.match(/\b(\d{1,3})\s*(?:s|sec|secs|seconds)\b/i);
    if (durExactMatch) {
      targetDurationSec = Number(durExactMatch[1]);
    }
  }

  let speakerFilter: string | undefined;
  const speakerMatch = raw.match(/\b(?:speaker|by|guest|host)\s+([a-z0-9_-]{2,24})\b/i);
  if (speakerMatch) {
    speakerFilter = speakerMatch[1].toLowerCase();
  }

  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !STOP_WORDS.has(t) && !/^\d+$/.test(t));

  return {
    rawPrompt: raw,
    topicKeywords: Array.from(new Set(tokens)),
    speakerFilter,
    targetDurationSec,
    maxDurationSec,
  };
}

function extractCandidateText(candidate: ClipCandidate): string {
  const parts: string[] = [];
  if (typeof candidate.text === 'string') parts.push(candidate.text);
  if (Array.isArray(candidate.words)) {
    parts.push(candidate.words.map(w => w.word).join(' '));
  }
  if (Array.isArray(candidate.whySelected)) {
    parts.push(candidate.whySelected.join(' '));
  }
  return parts.join(' ').toLowerCase();
}

export class MomentQueryMatcher {
  /**
   * Scores an AuditableEvaluation against a MomentQuery using transcript tokens,
   * speaker context, and duration constraints.
   */
  public static scoreCandidate(
    evaluation: AuditableEvaluation,
    query: MomentQuery
  ): MomentMatchResult {
    const c = evaluation.candidate;
    const text = extractCandidateText(c);
    const matchedKeywords = query.topicKeywords.filter(kw => text.includes(kw));

    const keywordScore =
      query.topicKeywords.length > 0
        ? matchedKeywords.length / query.topicKeywords.length
        : 0.5;

    const speakerMatched = !query.speakerFilter || text.includes(query.speakerFilter);
    const durationSec = Math.max(0, c.durationMs / 1000);
    let durationMatched = true;
    if (typeof query.maxDurationSec === 'number' && durationSec > query.maxDurationSec) {
      durationMatched = false;
    }
    if (typeof query.minDurationSec === 'number' && durationSec < query.minDurationSec) {
      durationMatched = false;
    }

    let durationScore = durationMatched ? 1.0 : 0.25;
    if (typeof query.targetDurationSec === 'number' && query.targetDurationSec > 0) {
      const diffRatio = Math.abs(durationSec - query.targetDurationSec) / query.targetDurationSec;
      durationScore = Math.max(0, 1 - Math.min(1, diffRatio));
    }

    const baseScore = evaluation.judgeDecision?.finalScore ?? c.hook ?? 0.5;
    const relevanceScore = Number(
      (
        keywordScore * 0.55 +
        (speakerMatched ? 0.15 : 0) +
        durationScore * 0.15 +
        Math.max(0, Math.min(1, baseScore)) * 0.15
      ).toFixed(4)
    );

    return {
      candidateId: c.candidateId,
      relevanceScore,
      matchedKeywords,
      speakerMatched,
      durationMatched,
    };
  }

  /**
   * Filters (when keywords exist) and re-ranks evaluations by MomentQuery relevance.
   * Falls back to full sorted list if strict keyword filtering yields zero matches.
   */
  public static filterAndRank(
    evaluations: AuditableEvaluation[],
    promptOrQuery: string | MomentQuery
  ): Array<{ evaluation: AuditableEvaluation; match: MomentMatchResult }> {
    const query = typeof promptOrQuery === 'string' ? parseMomentPrompt(promptOrQuery) : promptOrQuery;
    const scored = evaluations.map(evaluation => ({
      evaluation,
      match: this.scoreCandidate(evaluation, query),
    }));

    scored.sort((a, b) => b.match.relevanceScore - a.match.relevanceScore);

    if (query.topicKeywords.length > 0) {
      const matching = scored.filter(item => item.match.matchedKeywords.length > 0);
      if (matching.length > 0) {
        return matching;
      }
    }

    return scored;
  }
}
