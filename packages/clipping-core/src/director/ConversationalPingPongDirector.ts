/**
 * Conversational Multi-Speaker Ping-Pong AI Director
 * 
 * Diarization-driven camera director for podcasts, interviews, and conversational media:
 * - Detects monologue flows vs. rapid ping-pong turn-taking (< 1.8s) vs. simultaneous cross-talk.
 * - Monologue: Executes face punch-in on active speaker (FramingLevel: CLOSE_PUNCH_IN).
 * - Conversational Ping-Pong / Cross-Talk: Switches to split-screen stack (Top/Bottom 1080x1920).
 * - Enforces deadband hysteresis (minLayoutHoldMs) to prevent disorienting camera switches.
 * 
 * Pure deterministic zero-I/O calculation engine.
 */

import { BoundingBox } from './AutoFlipKinematicEngine';

export interface DiarizationTurn {
  speakerId: string;
  startMs: number;
  endMs: number;
  confidence?: number;
}

export interface SpeakerSpatialTrack {
  speakerId: string;
  timestampMs: number;
  bbox: BoundingBox;
  confidence?: number;
}

export type DirectorLayoutType = 'MONOLOGUE_PUNCH_IN' | 'SPLIT_SCREEN_STACK' | 'WIDE_ESTABLISHING';

export interface DirectorCut {
  cutIndex: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  layout: DirectorLayoutType;
  primarySpeakerId?: string;
  secondarySpeakerId?: string;
  primaryCropBox: BoundingBox;
  secondaryCropBox?: BoundingBox;
  rationale: string;
  turnCountInCut: number;
}

export interface PingPongDirectorOptions {
  monologueThresholdMs: number; // e.g. 2000ms: continuous speech triggers punch-in
  pingPongMaxTurnLatencyMs: number; // e.g. 1800ms: gap between speaker turns
  crossTalkOverlapMs: number; // e.g. 300ms: concurrent speech forces split
  minLayoutHoldMs: number; // e.g. 1500ms: prevent rapid jitter cuts
  minTurnConfidence?: number; // e.g. 0.4: filter low-confidence diarization turns
  minBackchannelDurationMs?: number; // e.g. 400ms: ignore isolated short backchannels before triggering split-screen
  targetWidth: number;
  targetHeight: number;
}

export interface PingPongDirectorResult {
  cuts: DirectorCut[];
  monologueRatio: number;
  splitScreenRatio: number;
  speakerParticipation: Record<string, number>;
  crossTalkMomentsCount: number;
}

export class ConversationalPingPongDirector {
  public static readonly DEFAULT_OPTIONS: PingPongDirectorOptions = {
    monologueThresholdMs: 2000,
    pingPongMaxTurnLatencyMs: 1800,
    crossTalkOverlapMs: 300,
    minLayoutHoldMs: 1500,
    minTurnConfidence: 0.4,
    minBackchannelDurationMs: 400,
    targetWidth: 1080,
    targetHeight: 1920,
  };

  /**
   * Directs camera cuts and layout mode dynamically from diarization and speaker spatial tracks.
   */
  public static directConversation(
    turns: DiarizationTurn[],
    tracks: SpeakerSpatialTrack[],
    videoDurationMs: number,
    sourceWidth: number = 1920,
    sourceHeight: number = 1080,
    userOptions: Partial<PingPongDirectorOptions> = {}
  ): PingPongDirectorResult {
    const options: PingPongDirectorOptions = { ...this.DEFAULT_OPTIONS, ...userOptions };

    if (!turns || turns.length === 0) {
      // Zero speaker turns fallback: Single static center crop cut
      const fallbackCrop: BoundingBox = {
        x: Math.round((sourceWidth - sourceHeight * (options.targetWidth / options.targetHeight)) / 2),
        y: 0,
        width: Math.round(sourceHeight * (options.targetWidth / options.targetHeight)),
        height: sourceHeight,
      };

      return {
        cuts: [{
          cutIndex: 0,
          startMs: 0,
          endMs: videoDurationMs,
          durationMs: videoDurationMs,
          layout: 'WIDE_ESTABLISHING',
          primaryCropBox: fallbackCrop,
          rationale: 'Zero diarization turns detected: Fallback wide establishing shot',
          turnCountInCut: 0,
        }],
        monologueRatio: 0,
        splitScreenRatio: 0,
        speakerParticipation: {},
        crossTalkMomentsCount: 0,
      };
    }

    // Step 1: Sort turns chronologically, drop low-confidence turns, and suppress isolated short backchannels
    const minConfidence = options.minTurnConfidence ?? 0.4;
    const minBackchannelMs = options.minBackchannelDurationMs ?? 400;
    const rawSortedTurns = [...turns]
      .filter(t => t.confidence === undefined || t.confidence >= minConfidence)
      .sort((a, b) => a.startMs - b.startMs);

    const sortedTurns = rawSortedTurns.filter((turn, idx) => {
      const dur = Math.max(0, turn.endMs - turn.startMs);
      if (dur >= minBackchannelMs) return true;
      // Preserve a brief turn only if the immediately following turn is the same speaker within pingPongMaxTurnLatencyMs
      const nextTurn = rawSortedTurns[idx + 1];
      return Boolean(
        nextTurn &&
        nextTurn.speakerId === turn.speakerId &&
        nextTurn.startMs - turn.endMs <= options.pingPongMaxTurnLatencyMs
      );
    });

    if (sortedTurns.length === 0) {
      const fallbackCrop: BoundingBox = {
        x: Math.round((sourceWidth - sourceHeight * (options.targetWidth / options.targetHeight)) / 2),
        y: 0,
        width: Math.round(sourceHeight * (options.targetWidth / options.targetHeight)),
        height: sourceHeight,
      };
      return {
        cuts: [{
          cutIndex: 0,
          startMs: 0,
          endMs: videoDurationMs,
          durationMs: videoDurationMs,
          layout: 'WIDE_ESTABLISHING',
          primaryCropBox: fallbackCrop,
          rationale: 'No turns remained after confidence/backchannel filtering: Fallback wide establishing shot',
          turnCountInCut: 0,
        }],
        monologueRatio: 0,
        splitScreenRatio: 0,
        speakerParticipation: {},
        crossTalkMomentsCount: 0,
      };
    }

    // Step 2: Calculate participation metrics & detect cross-talk moments
    let crossTalkCount = 0;
    const speakerDurations: Record<string, number> = {};

    for (let i = 0; i < sortedTurns.length; i++) {
      const turn = sortedTurns[i];
      const dur = Math.max(0, turn.endMs - turn.startMs);
      speakerDurations[turn.speakerId] = (speakerDurations[turn.speakerId] || 0) + dur;

      if (i > 0) {
        const prev = sortedTurns[i - 1];
        if (prev.speakerId !== turn.speakerId) {
          const overlap = prev.endMs - turn.startMs;
          if (overlap >= options.crossTalkOverlapMs) {
            crossTalkCount++;
          }
        }
      }
    }

    // Calculate percentage participation
    const totalSpeechMs = Object.values(speakerDurations).reduce((a, b) => a + b, 0) || 1;
    const speakerParticipation: Record<string, number> = {};
    for (const [spk, dur] of Object.entries(speakerDurations)) {
      speakerParticipation[spk] = Number(((dur / totalSpeechMs) * 100).toFixed(1));
    }

    // Step 3: Segment video into conversation episodes (Monologue vs Ping-Pong)
    const rawSegments = this.buildInitialSegments(sortedTurns, options, videoDurationMs);

    // Step 4: Apply deadband hysteresis smoothing (merge brief switches < minLayoutHoldMs)
    const smoothedSegments = this.applyHysteresisSmoothing(rawSegments, options.minLayoutHoldMs);

    // Step 5: Assign camera crop coordinates from spatial tracks
    const cuts: DirectorCut[] = [];
    let monologueMs = 0;
    let splitMs = 0;

    for (let i = 0; i < smoothedSegments.length; i++) {
      const seg = smoothedSegments[i];
      const durationMs = seg.endMs - seg.startMs;

      if (seg.layout === 'MONOLOGUE_PUNCH_IN') {
        monologueMs += durationMs;
      } else if (seg.layout === 'SPLIT_SCREEN_STACK') {
        splitMs += durationMs;
      }

      const { primaryCrop, secondaryCrop } = this.calculateCropsForSegment(
        seg,
        tracks,
        sourceWidth,
        sourceHeight,
        options
      );

      cuts.push({
        cutIndex: i,
        startMs: seg.startMs,
        endMs: seg.endMs,
        durationMs,
        layout: seg.layout,
        primarySpeakerId: seg.primarySpeakerId,
        secondarySpeakerId: seg.secondarySpeakerId,
        primaryCropBox: primaryCrop,
        secondaryCropBox: secondaryCrop,
        rationale: seg.rationale,
        turnCountInCut: seg.turnCount,
      });
    }

    const safeDuration = Math.max(1, videoDurationMs);

    return {
      cuts,
      monologueRatio: Number((monologueMs / safeDuration).toFixed(3)),
      splitScreenRatio: Number((splitMs / safeDuration).toFixed(3)),
      speakerParticipation,
      crossTalkMomentsCount: crossTalkCount,
    };
  }

  private static buildInitialSegments(
    turns: DiarizationTurn[],
    options: PingPongDirectorOptions,
    videoDurationMs: number
  ): Array<{
    startMs: number;
    endMs: number;
    layout: DirectorLayoutType;
    primarySpeakerId?: string;
    secondarySpeakerId?: string;
    rationale: string;
    turnCount: number;
  }> {
    const segments: Array<{
      startMs: number;
      endMs: number;
      layout: DirectorLayoutType;
      primarySpeakerId?: string;
      secondarySpeakerId?: string;
      rationale: string;
      turnCount: number;
    }> = [];

    let i = 0;
    while (i < turns.length) {
      const turn = turns[i];

      // Check if current turn is part of a rapid ping-pong conversation with adjacent turns
      let pingPongCount = 1;
      let lastSpeaker = turn.speakerId;
      let pingPongEnd = turn.endMs;
      let nextIdx = i + 1;
      let secondarySpeakerId: string | undefined = undefined;

      while (nextIdx < turns.length) {
        const nextTurn = turns[nextIdx];
        const gap = nextTurn.startMs - pingPongEnd;

        // Check if there is an alternating speaker within pingPongMaxTurnLatencyMs or overlapping
        if (nextTurn.speakerId !== lastSpeaker && gap <= options.pingPongMaxTurnLatencyMs) {
          pingPongCount++;
          secondarySpeakerId = nextTurn.speakerId;
          lastSpeaker = nextTurn.speakerId;
          pingPongEnd = Math.max(pingPongEnd, nextTurn.endMs);
          nextIdx++;
        } else {
          break;
        }
      }

      if (pingPongCount >= 3 || (pingPongCount >= 2 && turns[i + 1]?.startMs <= turns[i].endMs)) {
        // Active multi-speaker ping-pong / cross-talk episode
        segments.push({
          startMs: turn.startMs,
          endMs: pingPongEnd,
          layout: 'SPLIT_SCREEN_STACK',
          primarySpeakerId: turn.speakerId,
          secondarySpeakerId,
          rationale: `Rapid ping-pong exchange (${pingPongCount} turns with latency <= ${options.pingPongMaxTurnLatencyMs}ms)`,
          turnCount: pingPongCount,
        });
        i = nextIdx;
      } else {
        // Sustained Monologue segment
        segments.push({
          startMs: turn.startMs,
          endMs: turn.endMs,
          layout: 'MONOLOGUE_PUNCH_IN',
          primarySpeakerId: turn.speakerId,
          rationale: `Sustained monologue by ${turn.speakerId} (${turn.endMs - turn.startMs}ms)`,
          turnCount: 1,
        });
        i++;
      }
    }

    // Pad beginning if first turn starts after 0
    if (segments.length > 0 && segments[0].startMs > 0) {
      segments[0].startMs = 0;
    }

    // Pad end if last turn ends before videoDurationMs
    if (segments.length > 0 && segments[segments.length - 1].endMs < videoDurationMs) {
      segments[segments.length - 1].endMs = videoDurationMs;
    }

    return segments;
  }

  private static applyHysteresisSmoothing(
    segments: Array<{
      startMs: number;
      endMs: number;
      layout: DirectorLayoutType;
      primarySpeakerId?: string;
      secondarySpeakerId?: string;
      rationale: string;
      turnCount: number;
    }>,
    minHoldMs: number
  ): typeof segments {
    if (segments.length <= 1) return segments;

    const merged: typeof segments = [{ ...segments[0] }];

    for (let i = 1; i < segments.length; i++) {
      const curr = segments[i];
      const prev = merged[merged.length - 1];

      const prevDuration = prev.endMs - prev.startMs;

      // If previous segment was shorter than minHoldMs and has same layout or can absorb
      if (prevDuration < minHoldMs) {
        // Extend previous to encompass current or adopt current layout
        prev.endMs = curr.endMs;
        prev.turnCount += curr.turnCount;
        if (curr.layout === 'SPLIT_SCREEN_STACK') {
          prev.layout = 'SPLIT_SCREEN_STACK';
          prev.secondarySpeakerId = curr.secondarySpeakerId || prev.secondarySpeakerId;
          prev.rationale = `Absorbed short flicker: ${curr.rationale}`;
        }
      } else if (curr.layout === prev.layout && curr.primarySpeakerId === prev.primarySpeakerId) {
        // Same layout and speaker, merge directly
        prev.endMs = curr.endMs;
        prev.turnCount += curr.turnCount;
      } else {
        merged.push({ ...curr });
      }
    }

    return merged;
  }

  private static calculateCropsForSegment(
    segment: {
      startMs: number;
      endMs: number;
      layout: DirectorLayoutType;
      primarySpeakerId?: string;
      secondarySpeakerId?: string;
    },
    tracks: SpeakerSpatialTrack[],
    sourceWidth: number,
    sourceHeight: number,
    options: PingPongDirectorOptions
  ): { primaryCrop: BoundingBox; secondaryCrop?: BoundingBox } {
    const targetAspect = options.targetWidth / options.targetHeight;
    const cropH = sourceHeight;
    const cropW = Math.round(sourceHeight * targetAspect);
    const maxCropX = Math.max(0, sourceWidth - cropW);

    // Find spatial tracks within this segment's temporal window
    const relevantTracks = tracks.filter(t => t.timestampMs >= segment.startMs && t.timestampMs <= segment.endMs);

    if (segment.layout === 'SPLIT_SCREEN_STACK') {
      // In Split-Screen Stack (Top/Bottom 1080x1920):
      // Top Half: 1080 x 960 (Aspect 9:8)
      // Bottom Half: 1080 x 960 (Aspect 9:8)
      const stackHalfHeight = Math.round(sourceHeight);
      const stackHalfWidth = Math.round(sourceHeight * (options.targetWidth / (options.targetHeight / 2))); // 1080 / 960
      const clampedStackWidth = Math.min(stackHalfWidth, sourceWidth);
      const maxStartX = Math.max(0, sourceWidth - clampedStackWidth);

      const pTrack = this.selectRepresentativeTrack(relevantTracks, segment.primarySpeakerId, segment);
      const secondaryPool = segment.secondarySpeakerId
        ? relevantTracks
        : relevantTracks.filter(track => track.speakerId !== segment.primarySpeakerId);
      const sTrack = this.selectRepresentativeTrack(secondaryPool, segment.secondarySpeakerId, segment);

      const pCenterX = pTrack ? (pTrack.bbox.x + pTrack.bbox.width / 2) : (sourceWidth * 0.30);
      const sCenterX = sTrack ? (sTrack.bbox.x + sTrack.bbox.width / 2) : (sourceWidth * 0.70);

      const pX = Math.max(0, Math.min(Math.round(pCenterX - clampedStackWidth / 2), maxStartX));
      const sX = Math.max(0, Math.min(Math.round(sCenterX - clampedStackWidth / 2), maxStartX));

      return {
        primaryCrop: {
          x: pX,
          y: 0,
          width: clampedStackWidth,
          height: stackHalfHeight,
        },
        secondaryCrop: {
          x: sX,
          y: 0,
          width: clampedStackWidth,
          height: stackHalfHeight,
        },
      };
    }

    // Monologue Punch-In / Single Speaker
    const speakerTrack = this.selectRepresentativeTrack(relevantTracks, segment.primarySpeakerId, segment);
    const centerX = speakerTrack
      ? (speakerTrack.bbox.x + speakerTrack.bbox.width / 2)
      : (sourceWidth * 0.5);

    let left = Math.round(centerX - cropW / 2);
    left = Math.max(0, Math.min(left, maxCropX));

    return {
      primaryCrop: {
        x: left,
        y: 0,
        width: cropW,
        height: cropH,
      },
    };
  }

  /** Select a stable track rather than the first frame in a segment. */
  private static selectRepresentativeTrack(
    tracks: SpeakerSpatialTrack[],
    speakerId: string | undefined,
    segment: { startMs: number; endMs: number }
  ): SpeakerSpatialTrack | undefined {
    const candidates = speakerId
      ? tracks.filter(track => track.speakerId === speakerId)
      : tracks;
    if (candidates.length === 0) return undefined;

    const midpoint = (segment.startMs + segment.endMs) / 2;
    const ranked = candidates.map(track => ({
      track,
      score: (track.confidence ?? 1) * 2
        - Math.abs(track.timestampMs - midpoint) / Math.max(1, segment.endMs - segment.startMs),
    })).sort((a, b) => b.score - a.score);

    // Median-like temporal aggregation: average the best confident samples so
    // a detector glitch at the segment boundary cannot move the crop.
    const selected = ranked.slice(0, Math.max(1, Math.min(5, ranked.length)));
    const weightTotal = selected.reduce((sum, item) => sum + (item.track.confidence ?? 1), 0) || 1;
    const aggregate = selected.reduce((acc, item) => {
      const weight = (item.track.confidence ?? 1) / weightTotal;
      acc.x += item.track.bbox.x * weight;
      acc.y += item.track.bbox.y * weight;
      acc.width += item.track.bbox.width * weight;
      acc.height += item.track.bbox.height * weight;
      return acc;
    }, { x: 0, y: 0, width: 0, height: 0 });

    return {
      speakerId: speakerId || selected[0].track.speakerId,
      timestampMs: Math.round(midpoint),
      bbox: aggregate,
      confidence: Math.max(...selected.map(item => item.track.confidence ?? 1)),
    };
  }
}
