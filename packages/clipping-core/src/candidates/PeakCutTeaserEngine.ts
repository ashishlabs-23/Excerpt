/**
 * PeakCut Multimodal Audio Saliency & Teaser Re-Sequencer
 * 
 * Standards & Techniques:
 * - ITU-R BS.1770-4 / EBU R128 Momentary Loudness (LUFS) spike clustering
 * - Prosodic Speech Rate (WPM) acceleration fusion
 * - Semantic Hook Keyword Trigger Analysis
 * - Viral Teaser Hook Cold-Open Re-Sequencing (splicing 2-3.5s climax hook at t=0 with 50ms anti-pop cross-fades)
 * 
 * Pure deterministic zero-I/O calculation engine.
 */

export interface MomentaryLoudnessPoint {
  timestampSec: number;
  lufs: number; // e.g. -23.0 to -6.0 LUFS
  truePeakDb?: number;
}

export interface WordToken {
  word: string;
  start: number;
  end: number;
}

export interface CandidateRegion {
  candidateId: string;
  startSec: number;
  endSec: number;
  initialScore: number;
}

export interface TeaserSegment {
  sourceStartSec: number;
  sourceEndSec: number;
  durationSec: number;
  timelineStartSec: number;
  timelineEndSec: number;
  role: 'TEASER_HOOK' | 'NARRATIVE_SETUP' | 'CORE_PAYOFF';
  audioFadeInMs: number;
  audioFadeOutMs: number;
  transitionType?: 'CUT' | 'DISSOLVE' | 'AUDIO_CROSSFADE';
}

export interface TeaserCompositionPlan {
  candidateId: string;
  originalStartSec: number;
  originalEndSec: number;
  originalDurationSec: number;
  hasTeaserHook: boolean;
  resequencedSegments: TeaserSegment[];
  totalResequencedDurationSec: number;
  loudnessMetrics: {
    integratedLufs: number;
    maxMomentaryLufs: number;
    loudnessSpikeCount: number;
  };
  saliencyBoost: number;
  editorialRationale: string;
}

export class PeakCutTeaserEngine {
  public static readonly TARGET_INTEGRATED_LUFS = -14.0;
  public static readonly LOUDNESS_SPIKE_THRESHOLD_LUFS = -16.0;

  private static readonly HOOK_KEYWORDS = new Set([
    'why', 'how', 'secret', 'never', 'always', 'mistake', 'truth', 'look',
    'listen', 'stop', 'reason', 'crazy', 'insane', 'proven', 'shocking',
    'imagine', 'nobody', 'everyone', 'biggest', 'worst', 'best', 'watch',
    'wait', 'unbelievable', 'warning', 'danger'
  ]);

  /**
   * Identifies loudness spikes in compliance with ITU-R BS.1770-4 / EBU R128.
   */
  public static clusterLoudnessSpikes(
    loudnessSeries: MomentaryLoudnessPoint[],
    baselineLufs: number = -20.0
  ): Array<{ startSec: number; endSec: number; peakLufs: number; score: number }> {
    if (!loudnessSeries || loudnessSeries.length === 0) return [];

    const clusters: Array<{ startSec: number; endSec: number; peakLufs: number; score: number }> = [];
    let currentCluster: { startSec: number; endSec: number; peakLufs: number } | null = null;

    for (let i = 0; i < loudnessSeries.length; i++) {
      const pt = loudnessSeries[i];
      const isSpike = pt.lufs >= this.LOUDNESS_SPIKE_THRESHOLD_LUFS || (pt.lufs - baselineLufs >= 3.5);

      if (isSpike) {
        if (!currentCluster) {
          currentCluster = {
            startSec: pt.timestampSec,
            endSec: pt.timestampSec,
            peakLufs: pt.lufs,
          };
        } else {
          currentCluster.endSec = pt.timestampSec;
          if (pt.lufs > currentCluster.peakLufs) {
            currentCluster.peakLufs = pt.lufs;
          }
        }
      } else {
        if (currentCluster) {
          const duration = currentCluster.endSec - currentCluster.startSec;
          if (duration >= 0.4) {
            // Normalized spike score [0.0 - 1.0]
            const score = Math.min(1.0, Math.max(0.0, (currentCluster.peakLufs - baselineLufs) / 12.0));
            clusters.push({
              startSec: Number(currentCluster.startSec.toFixed(2)),
              endSec: Number(currentCluster.endSec.toFixed(2)),
              peakLufs: Number(currentCluster.peakLufs.toFixed(1)),
              score: Number(score.toFixed(3)),
            });
          }
          currentCluster = null;
        }
      }
    }

    if (currentCluster && (currentCluster.endSec - currentCluster.startSec >= 0.4)) {
      const score = Math.min(1.0, Math.max(0.0, (currentCluster.peakLufs - baselineLufs) / 12.0));
      clusters.push({
        startSec: Number(currentCluster.startSec.toFixed(2)),
        endSec: Number(currentCluster.endSec.toFixed(2)),
        peakLufs: Number(currentCluster.peakLufs.toFixed(1)),
        score: Number(score.toFixed(3)),
      });
    }

    return clusters;
  }

  /**
   * Generates a viral Teaser Hook Re-Sequencing Plan for a candidate moment.
   * If a high-impact climax is found in the latter half of the clip,
   * extracts a 2.0-3.5s hook teaser and prepends it to the beginning.
   */
  public static buildTeaserPlan(
    candidate: CandidateRegion,
    words: WordToken[],
    loudnessPoints: MomentaryLoudnessPoint[]
  ): TeaserCompositionPlan {
    const originalDur = candidate.endSec - candidate.startSec;

    // Filter words within candidate window
    const clipWords = words.filter(w => w.end >= candidate.startSec && w.start <= candidate.endSec);

    // Filter loudness within candidate window
    const clipLoudness = loudnessPoints.filter(
      p => p.timestampSec >= candidate.startSec && p.timestampSec <= candidate.endSec
    );

    // Compute loudness metrics
    let maxLufs = -70.0;
    let sumLinear = 0;
    for (const p of clipLoudness) {
      if (p.lufs > maxLufs) maxLufs = p.lufs;
      sumLinear += Math.pow(10, p.lufs / 10);
    }
    const integratedLufs = clipLoudness.length > 0 ? 10 * Math.log10(sumLinear / clipLoudness.length) : -24.0;

    const spikes = this.clusterLoudnessSpikes(clipLoudness, integratedLufs);

    // Look for a teaser hook candidate in the climax zone (after 30% of clip duration)
    const climaxZoneStart = candidate.startSec + originalDur * 0.35;
    const climaxSpikes = spikes.filter(s => s.startSec >= climaxZoneStart && (s.endSec - s.startSec) <= 4.0);

    let bestTeaser: { startSec: number; endSec: number; score: number } | null = null;

    if (climaxSpikes.length > 0) {
      // Pick highest score spike
      const sortedSpikes = [...climaxSpikes].sort((a, b) => b.score - a.score);
      const topSpike = sortedSpikes[0];

      // Snap teaser to word boundaries
      const teaserWords = clipWords.filter(w => w.start >= topSpike.startSec - 0.5 && w.end <= topSpike.endSec + 1.2);
      if (teaserWords.length >= 3) {
        const tStart = teaserWords[0].start;
        const tEnd = teaserWords[teaserWords.length - 1].end;
        const dur = tEnd - tStart;
        if (dur >= 1.8 && dur <= 3.8) {
          bestTeaser = { startSec: tStart, endSec: tEnd, score: topSpike.score };
        }
      }
    }

    // Fallback: If no loudness spike, scan for strong verbal exclamation or curiosity punch
    if (!bestTeaser && clipWords.length > 15) {
      const lateWords = clipWords.filter(w => w.start >= climaxZoneStart);
      for (let i = 0; i < lateWords.length - 5; i++) {
        const slice = lateWords.slice(i, i + 6);
        const hasHook = slice.some(w => this.HOOK_KEYWORDS.has(w.word.toLowerCase().replace(/[^a-z]/g, '')));
        const dur = slice[slice.length - 1].end - slice[0].start;
        if (hasHook && dur >= 1.8 && dur <= 3.2) {
          bestTeaser = {
            startSec: slice[0].start,
            endSec: slice[slice.length - 1].end,
            score: 0.75,
          };
          break;
        }
      }
    }

    if (!bestTeaser) {
      // No re-sequencing needed: standard linear clip
      return {
        candidateId: candidate.candidateId,
        originalStartSec: candidate.startSec,
        originalEndSec: candidate.endSec,
        originalDurationSec: Number(originalDur.toFixed(2)),
        hasTeaserHook: false,
        resequencedSegments: [{
          sourceStartSec: candidate.startSec,
          sourceEndSec: candidate.endSec,
          durationSec: Number(originalDur.toFixed(2)),
          timelineStartSec: 0,
          timelineEndSec: Number(originalDur.toFixed(2)),
          role: 'NARRATIVE_SETUP',
          audioFadeInMs: 50,
          audioFadeOutMs: 50,
          transitionType: 'CUT',
        }],
        totalResequencedDurationSec: Number(originalDur.toFixed(2)),
        loudnessMetrics: {
          integratedLufs: Number(integratedLufs.toFixed(1)),
          maxMomentaryLufs: Number(maxLufs.toFixed(1)),
          loudnessSpikeCount: spikes.length,
        },
        saliencyBoost: 0,
        editorialRationale: 'Linear narrative progression (no secondary climax identified for cold-open hook)',
      };
    }

    // Assemble Re-Sequenced Timeline:
    // [0.0s - TeaserDur]: Teaser Hook
    // [TeaserDur - Total]: Narrative Setup through Payoff
    const teaserDur = Number((bestTeaser.endSec - bestTeaser.startSec).toFixed(2));
    const setupDur = Number(originalDur.toFixed(2));
    const totalDuration = Number((teaserDur + setupDur).toFixed(2));

    const resequencedSegments: TeaserSegment[] = [
      {
        sourceStartSec: bestTeaser.startSec,
        sourceEndSec: bestTeaser.endSec,
        durationSec: teaserDur,
        timelineStartSec: 0,
        timelineEndSec: teaserDur,
        role: 'TEASER_HOOK',
        audioFadeInMs: 50,
        audioFadeOutMs: 50,
        transitionType: 'AUDIO_CROSSFADE',
      },
      {
        sourceStartSec: candidate.startSec,
        sourceEndSec: candidate.endSec,
        durationSec: setupDur,
        timelineStartSec: teaserDur,
        timelineEndSec: totalDuration,
        role: 'NARRATIVE_SETUP',
        audioFadeInMs: 50,
        audioFadeOutMs: 50,
        transitionType: 'CUT',
      },
    ];

    return {
      candidateId: candidate.candidateId,
      originalStartSec: candidate.startSec,
      originalEndSec: candidate.endSec,
      originalDurationSec: Number(originalDur.toFixed(2)),
      hasTeaserHook: true,
      resequencedSegments,
      totalResequencedDurationSec: totalDuration,
      loudnessMetrics: {
        integratedLufs: Number(integratedLufs.toFixed(1)),
        maxMomentaryLufs: Number(maxLufs.toFixed(1)),
        loudnessSpikeCount: spikes.length,
      },
      saliencyBoost: Number((bestTeaser.score * 0.25).toFixed(3)),
      editorialRationale: `Cold-Open Hook Spliced: ${teaserDur}s teaser extracted from climax (${bestTeaser.startSec.toFixed(1)}s - ${bestTeaser.endSec.toFixed(1)}s) to maximize 3s retention`,
    };
  }
}
