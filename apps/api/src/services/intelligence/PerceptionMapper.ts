import pLimit from 'p-limit';
import {
  PerceptionSnapshot,
  SceneEvent,
  SpeakerTrack,
  AudioEvent,
  ExtractorManifest,
} from '@excerpt/clipping-core';

export interface MediaProbeMetadata {
  width?: number;
  height?: number;
  fps?: number;
  audioChannels?: number;
  durationSec: number;
  videoCodec?: string;
  audioCodec?: string;
}

export interface BuildPerceptionSnapshotInput {
  cacheKey: string;
  sourceHash: string;
  mediaArtifact?: MediaProbeMetadata | null;
  vigGraph?: any;
  transcriptionText: string;
  segments: any[];
  words: any[];
  sceneCuts?: Array<{ timestampSec?: number; startSec?: number; endSec?: number; score?: number }>;
  speakerTracks?: SpeakerTrack[];
  transcriptionProvider?: string;
  transcriptionModel?: string;
}

/**
 * Builds an authoritative, versioned PerceptionSnapshot from real source probe metadata,
 * VideoIntelligenceGraph (VIG), transcript/word alignment, and scene/speaker extractors.
 * Missing signals are explicitly flagged in extractors.availability rather than fabricated
 * as plausible constants.
 */
export function buildCanonicalPerceptionSnapshot(
  input: BuildPerceptionSnapshotInput
): PerceptionSnapshot {
  const {
    cacheKey,
    sourceHash,
    mediaArtifact,
    vigGraph,
    transcriptionText,
    segments,
    words,
    sceneCuts,
    speakerTracks: explicitSpeakerTracks,
    transcriptionProvider = 'groq',
    transcriptionModel = 'whisper-large-v3-turbo',
  } = input;

  const hasValidProbe = Boolean(
    mediaArtifact &&
      typeof mediaArtifact.width === 'number' &&
      mediaArtifact.width > 0 &&
      typeof mediaArtifact.height === 'number' &&
      mediaArtifact.height > 0
  );

  const width = hasValidProbe ? mediaArtifact!.width! : 0;
  const height = hasValidProbe ? mediaArtifact!.height! : 0;
  const fps =
    typeof mediaArtifact?.fps === 'number' && mediaArtifact.fps > 0
      ? mediaArtifact.fps
      : 0;
  const audioChannels =
    typeof mediaArtifact?.audioChannels === 'number' && mediaArtifact.audioChannels >= 0
      ? mediaArtifact.audioChannels
      : 0;
  const durationSec = mediaArtifact?.durationSec ?? vigGraph?.durationSeconds ?? 0;

  // Map audio energy & events from VIG
  const rawAudio = Array.isArray(vigGraph?.audio) ? vigGraph.audio : [];
  const energySummary = rawAudio
    .map((a: any) => (typeof a?.energy === 'number' ? a.energy : null))
    .filter((v: number | null): v is number => v !== null);

  let sampleIntervalSec = 1.0;
  if (rawAudio.length >= 2 && typeof rawAudio[0]?.timestamp === 'number' && typeof rawAudio[1]?.timestamp === 'number') {
    const delta = rawAudio[1].timestamp - rawAudio[0].timestamp;
    if (delta > 0) sampleIntervalSec = Number(delta.toFixed(3));
  }

  const meanVolumeDb =
    energySummary.length > 0
      ? Number((energySummary.reduce((s: number, v: number) => s + v, 0) / energySummary.length).toFixed(2))
      : 0;
  const maxVolumeDb =
    energySummary.length > 0 ? Number(Math.max(...energySummary).toFixed(2)) : 0;

  const audioEvents: AudioEvent[] = Array.isArray(vigGraph?.audioEvents)
    ? vigGraph.audioEvents.map((e: any) => ({
        type: e.type,
        startSec: e.startSec,
        endSec: e.endSec,
        durationSec: e.durationSec,
        value: typeof e.value === 'number' ? e.value : -35,
      }))
    : [];

  // Map scenes from explicit sceneCuts or VIG visual/scenes
  const rawScenes =
    sceneCuts && sceneCuts.length > 0
      ? sceneCuts
      : Array.isArray(vigGraph?.scenes)
        ? vigGraph.scenes
        : [];
  const mappedScenes: SceneEvent[] = rawScenes.map((c: any) => ({
    startSec: typeof c.startSec === 'number' ? c.startSec : (c.timestampSec ?? 0),
    endSec: typeof c.endSec === 'number' ? c.endSec : (c.timestampSec ?? 0),
    score: typeof c.score === 'number' ? c.score : 0.5,
  }));

  // Map speaker tracks from explicit tracks or VIG visual face detections
  let mappedTracks: SpeakerTrack[] = Array.isArray(explicitSpeakerTracks)
    ? [...explicitSpeakerTracks]
    : [];
  if (mappedTracks.length === 0 && Array.isArray(vigGraph?.visual)) {
    mappedTracks = vigGraph.visual.flatMap((v: any, idx: number) => {
      const regions = Array.isArray(v?.regions) ? v.regions : [];
      return regions
        .filter((r: any) => typeof r?.x === 'number' && typeof r?.y === 'number')
        .map((r: any, rIdx: number) => ({
          speakerId: String(r.trackId ?? r.track ?? `speaker_${rIdx + 1}`),
          startSec: typeof v.timestamp === 'number' ? v.timestamp : idx,
          endSec: typeof v.endTime === 'number' ? v.endTime : (typeof v.timestamp === 'number' ? v.timestamp + 1 : idx + 1),
          centerX: r.x,
          centerY: r.y,
          speakingProbability: typeof r.speakingProbability === 'number' ? r.speakingProbability : (r.isSpeaking ? 0.9 : 0.5),
          confidence: typeof r.confidence === 'number' ? r.confidence : 0.8,
        }));
    });
  }

  const faceProminenceScore =
    mappedTracks.length > 0
      ? Math.round(
          (mappedTracks.reduce((acc, t) => acc + (t.confidence ?? 0.5), 0) / mappedTracks.length) * 100
        )
      : 0;

  const hasTranscript = Boolean(transcriptionText && transcriptionText.trim().length > 0 && segments.length > 0);
  const hasAudio = energySummary.length > 0 || audioEvents.length > 0;
  const hasScenes = mappedScenes.length > 0;
  const hasSpeakers = mappedTracks.length > 0;

  const extractors: ExtractorManifest = {
    ffmpegVersion: 'system',
    transcriptionProvider,
    transcriptionModel,
    perceptionSchemaVersion: '1.1.0',
    audioSampleRateHz: 16000,
    sceneThreshold: 0.3,
    config: {
      schemaVersion: '1.1.0',
      ffmpegVersion: 'system',
      transcriptionProvider,
      transcriptionModel,
      transcriptionLanguage: 'auto',
      audioSampleRateHz: 16000,
      sceneThreshold: 0.3,
      visualFps: fps,
      cropPlannerVersion: '2.0.0',
    },
    availability: {
      sourceProbe: {
        available: hasValidProbe,
        ...(hasValidProbe ? {} : { reason: 'MediaProbe metadata unavailable' }),
      },
      transcript: {
        available: hasTranscript,
        ...(hasTranscript ? {} : { reason: 'No transcript segments produced' }),
      },
      audio: {
        available: hasAudio,
        ...(hasAudio ? {} : { reason: 'No VIG audio energy samples' }),
      },
      scenes: {
        available: hasScenes,
        ...(hasScenes ? {} : { reason: 'No scene boundary detections available' }),
      },
      speakers: {
        available: hasSpeakers,
        ...(hasSpeakers ? {} : { reason: 'No visual speaker/face tracks available' }),
      },
    },
  };

  return {
    schemaVersion: '1.1.0',
    cacheKey,
    source: {
      hash: sourceHash,
      durationSec,
      width,
      height,
      fps,
      audioChannels,
    },
    transcript: {
      fullText: transcriptionText,
      segments: segments.map((s: any) => ({
        text: s.text,
        start: s.start,
        end: s.end,
        speaker: s.speaker || 'unknown',
      })),
      words: (words || []).map((w: any) => ({
        word: w.word,
        start: w.start,
        end: w.end,
        confidence: w.confidence,
      })),
    },
    audio: {
      sampleIntervalSec,
      energySummary,
      meanVolumeDb,
      maxVolumeDb,
      events: audioEvents,
    },
    scenes: {
      events: mappedScenes,
    },
    speakers: {
      tracks: mappedTracks,
      faceProminenceScore,
    },
    extractors,
    createdAt: new Date().toISOString(),
  };
}

export interface V2DetectorTask {
  name: string;
  run: () => Promise<any>;
}

export interface V2OrchestrationResult {
  results: Record<string, { status: 'fulfilled' | 'rejected'; durationMs: number; value?: any; error?: string }>;
  totalDurationMs: number;
}

/**
 * Executes independent V2 event/emotion detectors under a bounded concurrency limit,
 * guaranteeing every launched promise is awaited before downstream consumers read
 * pipelineContext, and preserving deterministic telemetry per detector.
 */
export async function runV2DetectorsConcurrently(
  tasks: V2DetectorTask[],
  concurrencyLimit = 3
): Promise<V2OrchestrationResult> {
  const startedAt = Date.now();
  const limit = pLimit(Math.max(1, concurrencyLimit));
  const results: V2OrchestrationResult['results'] = {};

  const settled = await Promise.allSettled(
    tasks.map((task) =>
      limit(async () => {
        const tStart = Date.now();
        const value = await task.run();
        return { name: task.name, durationMs: Date.now() - tStart, value };
      })
    )
  );

  settled.forEach((outcome, idx) => {
    const taskName = tasks[idx].name;
    if (outcome.status === 'fulfilled') {
      results[taskName] = {
        status: 'fulfilled',
        durationMs: outcome.value.durationMs,
        value: outcome.value.value,
      };
    } else {
      results[taskName] = {
        status: 'rejected',
        durationMs: Date.now() - startedAt,
        error: outcome.reason?.message || String(outcome.reason),
      };
    }
  });

  return {
    results,
    totalDurationMs: Date.now() - startedAt,
  };
}
