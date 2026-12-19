import { StoryArc, CandidateRange } from '../../types/pipeline';
import {
  ContentShape,
  PlatformDurationCap,
  getContentShapeDurationPolicy,
} from '../../planning/types';

export interface MultimodalEventTrigger {
  timestampSec: number;
  score?: number;
  label?: string;
}

export interface CandidateGenerationOptions {
  contentShape?: ContentShape;
  platformCap?: PlatformDurationCap;
  sourceDurationSec?: number;
  visualEvents?: MultimodalEventTrigger[];
  audioPeaks?: MultimodalEventTrigger[];
}

export class CandidateGenerator {
  
  /**
   * Generates multiple distinct edit boundaries (candidates) for a single StoryArc.
   * Uses content-shape & platform-cap duration policies instead of a global 60s cap.
   */
  public generateCandidates(
    story: StoryArc,
    options: CandidateGenerationOptions = {}
  ): StoryArc {
    const candidates: CandidateRange[] = [];
    const {
      contentShape = 'insight',
      platformCap,
      sourceDurationSec,
    } = options;

    const policy = getContentShapeDurationPolicy(contentShape, platformCap);
    const hardMaxSec = policy.hardMaxSec ?? policy.maxSec;
    const targetSec = policy.targetSec ?? Math.round((policy.minSec + policy.maxSec) / 2);

    // Core boundaries (finite, non-negative, clamped to sourceDuration if provided)
    const rawHookStart = Number.isFinite(story.boundaries.hook_start) ? Math.max(0, story.boundaries.hook_start) : 0;
    const rawClimax = Number.isFinite(story.boundaries.climax) ? Math.max(rawHookStart, story.boundaries.climax) : rawHookStart;
    const rawResolution = Number.isFinite(story.boundaries.resolution) ? Math.max(rawHookStart + 1, story.boundaries.resolution) : rawHookStart + targetSec;
    const clampEnd = (t: number) =>
      typeof sourceDurationSec === 'number' && Number.isFinite(sourceDurationSec)
        ? Math.min(sourceDurationSec, t)
        : t;

    const hook_start = rawHookStart;
    const climax = rawClimax;
    const resolution = clampEnd(rawResolution);
    const coreDuration = Math.max(0, resolution - hook_start);

    // 1. The Core Cut (bounded by policy hardMaxSec when applicable)
    candidates.push({
      start: hook_start,
      end: coreDuration > hardMaxSec ? clampEnd(hook_start + hardMaxSec) : resolution,
      reasoning: `Core ${contentShape} story arc from hook to resolution.`,
    });

    // 2. The Tight Cut (Focus heavily on climax and payoff)
    if (coreDuration > Math.max(20, policy.minSec)) {
      const tightStart = Math.max(hook_start, climax - Math.min(15, targetSec * 0.5));
      candidates.push({
        start: tightStart,
        end: clampEnd(Math.min(resolution, tightStart + policy.maxSec)),
        reasoning: 'Tightened cut skipping early context to focus on climax.',
      });
    }

    // 3. The Contextual Cut (Include breathing room before hook, bounded by hardMaxSec)
    const ctxStart = Math.max(0, hook_start - 5);
    const ctxEnd = clampEnd(Math.min(resolution + 2, ctxStart + hardMaxSec));
    candidates.push({
      start: ctxStart,
      end: ctxEnd,
      reasoning: 'Looser cut providing more context before the hook and after resolution.',
    });

    // 4. Platform-Specific Cut when core exceeds target window
    if (coreDuration > policy.maxSec) {
      candidates.push({
        start: hook_start,
        end: clampEnd(hook_start + Math.min(policy.maxSec, hardMaxSec)),
        reasoning: `Platform-aligned ${platformCap || contentShape} (${Math.min(policy.maxSec, hardMaxSec)}s) cut.`,
      });
    }

    // 5. Multimodal Visual/Audio Peak Cut (for low-dialogue / sports / demo moments)
    const triggers = [
      ...(options.visualEvents || []).map(e => ({ ...e, kind: 'visual' as const })),
      ...(options.audioPeaks || []).map(e => ({ ...e, kind: 'audio' as const })),
    ].filter(t => Number.isFinite(t.timestampSec) && t.timestampSec >= 0);

    if (triggers.length > 0) {
      triggers.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      const topTrigger = triggers[0];
      const leadSec = Math.min(8, Math.max(3, targetSec * 0.25));
      const peakStart = Math.max(0, topTrigger.timestampSec - leadSec);
      const peakEnd = clampEnd(Math.min(peakStart + hardMaxSec, Math.max(peakStart + policy.minSec, topTrigger.timestampSec + targetSec * 0.75)));
      if (peakEnd > peakStart) {
        candidates.push({
          start: peakStart,
          end: peakEnd,
          reasoning: `Multimodal ${topTrigger.kind} peak window${topTrigger.label ? ` (${topTrigger.label})` : ''}.`,
        });
      }
    }

    // Deduplicate identical or near-identical candidate windows and drop degenerate ranges
    const deduped: CandidateRange[] = [];
    for (const c of candidates) {
      if (!Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start) {
        continue;
      }
      const isDuplicate = deduped.some(
        existing => Math.abs(existing.start - c.start) < 0.5 && Math.abs(existing.end - c.end) < 0.5
      );
      if (!isDuplicate) {
        deduped.push(c);
      }
    }

    story.candidate_ranges = deduped;
    return story;
  }
}
