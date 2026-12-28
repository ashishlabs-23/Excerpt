import path from 'path';
import dotenv from 'dotenv';
import fs from 'fs';
import crypto from 'crypto';
import pLimit from 'p-limit';
import { execFile } from 'child_process';

// Robust .env finder for monorepo environments
const envPaths = [
  path.join(process.cwd(), '.env'),
  path.join(process.cwd(), '../../.env'),
  path.resolve(__dirname, '../../../../.env'),
];
const foundEnv = envPaths.find(p => fs.existsSync(p));
if (foundEnv) {
  dotenv.config({ path: foundEnv });
  console.log(`[Worker]: Godmode Env Loaded from ${foundEnv}`);
} else {
  dotenv.config();
}


import { VideoProcessor, getBinaryPath } from '../services/videoProcessor';
import { StorageService } from '../services/storageService';
import { DatabaseService } from '../services/supabaseService';
import { TranscriptionService, TranscriptionResult, WordInfo } from '../services/transcriptionService';
import { AIService } from '../services/aiService';
import { GraphBuilderService } from '../services/intelligence/GraphBuilderService';
import { EventGraphBuilder } from '../services/intelligence/EventGraphBuilder';
import { StoryBuilderService } from '../services/intelligence/StoryBuilderService';
import { CriticEngine } from '../services/intelligence/CriticEngine';
import { PersonaRankingEngine } from '../services/intelligence/PersonaRankingEngine';
import { CaptionService } from '../services/captionService';
import { fallbackClipService } from '../services/fallbackClipService';
// Job state is owned exclusively by Supabase. Use db.updateJob() for all status mutations.
import { NexusRegistry } from '../services/nexus/NexusRegistry';
import { LearningService } from '../services/nexus/LearningService';
import { JobStateMachine, JobStatus } from '../utils/JobStateMachine';
import { JobFinalizerService } from '../services/render/JobFinalizerService';
import { computeRenderCacheKey } from '../services/render/renderCacheKey';
import { NEXUS_FEATURES, isMultiModalEnabled, EXPERIMENTAL_FEATURES, isOrchestratorEnabled, ORCHESTRATOR_FEATURES, getActiveTiers, MIN_QUALIFYING_EVENT_CONFIDENCE } from '../config/features';
import { CategoryClassifier } from '../services/intelligence/CategoryClassifier';
import { createDefaultContext, PipelineContext } from '../services/intelligence/PipelineContext';
import { downloadEngine } from '../services/download';
import { readHeatmapFromInfoJson } from '../services/download/DownloadEngine';
import { extractCandidateHeatmapScore, HeatmapSegment } from '../services/download/heatmapParser';
import { EventEngine } from '../services/intelligence/EventEngine';
import { CrowdExcitementEngine } from '../services/intelligence/CrowdExcitementEngine';
import { CommentaryEmotionEngine } from '../services/intelligence/CommentaryEmotionEngine';
import { CelebrationDetector } from '../services/intelligence/CelebrationDetector';
import { ReplayDetector } from '../services/intelligence/ReplayDetector';
import { WowMomentEngine } from '../services/intelligence/WowMomentEngine';
import { SmartBoundaryEngine } from '../services/intelligence/SmartBoundaryEngine';
import { EmotionThumbnailEngine } from '../services/intelligence/EmotionThumbnailEngine';
import { installConsoleLogger, withLogContext } from '../services/logger';
import { assertSafeRemoteVideoUrl } from '../services/urlSafety';
import {
  correctSpelling,
  rankClipCandidates,
  validateGeneratedFile,
  snapToSegmentBoundary,
  protectClipBoundaries,
} from '../services/pipelineUtils';
import { validateClip } from '../services/clipValidator';
// Voiceover process disabled in videoWorker as per the new isolated architecture.
import { broadcastGraphicsDetector } from '../services/intelligence/BroadcastGraphicsDetector';
import { visualDebugger } from '../services/intelligence/VisualDebugger';
import { narrativeIntelligenceEngine } from '../services/intelligence/NarrativeIntelligenceEngine';
import { Readable } from 'stream';
import { AcousticBoundarySnapper, BoundaryPlanner, SemanticUnitTokenizer, PerceptionSnapshot, STANDARD_BOUNDARY_PROFILES, DURATION_PROFILE_TARGETS, MomentQueryMatcher, CandidateGenerator, ContentShape, PlatformDurationCap, createCorrelationId, buildOneSecondSignalTimeline } from '@excerpt/clipping-core';
import { ContextCoherenceGuard } from '../services/intelligence/ContextCoherenceGuard';
import { SceneCutSnapper } from '../services/intelligence/SceneCutSnapper';
import { MultiScaleStoryEngine } from '../services/intelligence/MultiScaleStoryEngine';
import { MicroJumpCutter } from '../services/intelligence/MicroJumpCutter';
import { curiosityGapEngine } from '../services/intelligence/CuriosityGapEngine';
import { payoffDetectionEngine } from '../services/intelligence/PayoffDetectionEngine';
import { emotionIntelligenceEngine } from '../services/intelligence/EmotionIntelligenceEngine';
import { retentionPredictionEngine } from '../services/intelligence/RetentionPredictionEngine';
import { viralPatternEngine } from '../services/intelligence/ViralPatternEngine';
import { clipCompletenessEngine } from '../services/intelligence/ClipCompletenessEngine';
import { viewerSatisfactionEngine } from '../services/intelligence/ViewerSatisfactionEngine';
import { universalWowMomentEngineV2 } from '../services/intelligence/UniversalWowMomentEngineV2';
import { learningSubsystem } from '../services/intelligence/LearningSubsystem';
import { editorialPlanEvaluator } from '../services/intelligence/EditorialPlanEvaluator';
import { boundaryPolicyLoader } from '../services/intelligence/BoundaryPolicyLoader';
import { IntelligenceOrchestrator, OrchestrationContext } from '../services/nexus/IntelligenceOrchestrator';
import { classifyPipelineError } from '../utils/errorClassifier';
import { bRollDetector } from '../services/intelligence/BRollDetector';
import {
  buildCanonicalPerceptionSnapshot,
  runV2DetectorsConcurrently,
} from '../services/intelligence/PerceptionMapper';

import {
  createRenderPlan,
  DeliveryValidator,
  DEFAULT_PIPELINE_CONFIG,
  createClipProject,
  createPublicationPlan,
  createSingleSubjectComposition,
} from '@excerpt/clipping-core';
import { TimelineEvent, JobDebugData, JobPerformanceMetrics } from '../types/diagnostics';
import { firebaseDb } from '../services/firebaseService';

installConsoleLogger();

const processor = new VideoProcessor();
const storage = StorageService.getInstance();
const db = new DatabaseService();
const transcriptionService = new TranscriptionService();
const aiService = new AIService();
const captionService = new CaptionService();
const graphBuilderService = new GraphBuilderService();
const eventGraphBuilder = new EventGraphBuilder();
const storyBuilderService = new StoryBuilderService();
// Core CandidateGenerator from @excerpt/clipping-core (replaces legacy local copy)
const candidateGenerator = new CandidateGenerator();
const criticEngine = new CriticEngine();
const personaRankingEngine = new PersonaRankingEngine();
const nexus = NexusRegistry.getInstance();
const learning = LearningService.getInstance();
const categoryClassifier = new CategoryClassifier();
const eventEngine = new EventEngine();
const crowdExcitementEngine = new CrowdExcitementEngine();
const commentaryEmotionEngine = new CommentaryEmotionEngine();
const celebrationDetector = new CelebrationDetector();
const replayDetector = new ReplayDetector();
const wowMomentEngine = new WowMomentEngine();
const smartBoundaryEngine = new SmartBoundaryEngine();
const emotionThumbnailEngine = new EmotionThumbnailEngine();
const coherenceGuard = new ContextCoherenceGuard();
const sceneSnapper = new SceneCutSnapper();
const storyEngine = new MultiScaleStoryEngine();
const jumpCutter = new MicroJumpCutter(0.35, 0.25);


function envNumber(name: string, fallback: number, min: number) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? Math.max(min, parsed) : fallback;
}

const JOB_MAX_ATTEMPTS = envNumber('EXCERPT_JOB_MAX_ATTEMPTS', 3, 1);
const JOB_RETRY_BASE_MS = envNumber('EXCERPT_JOB_RETRY_BASE_MS', 5000, 1000);
const JOB_RETRY_MAX_MS = Math.max(
  JOB_RETRY_BASE_MS,
  envNumber('EXCERPT_JOB_RETRY_MAX_MS', 60000, JOB_RETRY_BASE_MS)
);
// When transcription fails (timeout / provider unavailable), allow fallback to
// heuristic draft clips only when explicitly opted in. Default: re-throw so the
// retry mechanism handles it with exponential backoff.
const TRANSCRIPTION_ALLOW_RECOVERY = process.env.EXCERPT_TRANSCRIPTION_ALLOW_RECOVERY === 'true';

interface PlannedClip {
  id: string;
  start_time: number;
  end_time: number;
  title: string;
  content: string;
  virality_score: number;
  clip_score?: number;
  hook?: string;
  summary?: string;
  reason?: string;
  face_focus_score?: number;
  score_breakdown?: {
    speech_energy?: number;
    emotion_score?: number;
    keyword_importance?: number;
    face_presence_score?: number;
    motion_intensity?: number;
  };
  isRecovery?: boolean;
}

interface StageMetric {
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  status: 'success' | 'skipped' | 'failed';
  fallback_used?: boolean;
  error?: string;
  [key: string]: any;
}

export function buildRecoveryClips(totalDuration: number, requestedClips: number): PlannedClip[] {
  const safeDuration = Math.max(1, Number.isFinite(totalDuration) ? Number(totalDuration.toFixed(2)) : 1);
  const clipCount = safeDuration < 20
    ? 1
    : Math.max(1, Math.min(requestedClips || 1, Math.max(1, Math.floor(safeDuration / 20) || 1)));
  const clipDuration = safeDuration < 30
    ? safeDuration
    : Math.min(45, Math.max(15, Math.floor(safeDuration / clipCount)));
  const availableWindow = Math.max(0, safeDuration - clipDuration);
  const step = clipCount === 1 ? 0 : availableWindow / (clipCount - 1);

  return Array.from({ length: clipCount }, (_, index) => {
    const start = Number(Math.max(0, index * step).toFixed(2));
    const end = Number(Math.min(safeDuration, start + clipDuration).toFixed(2));
    const recoverySummary = 'AI services were unavailable, so Excerpt generated a draft clip directly from the source timeline.';
    return {
      id: `recovery_clip_${index + 1}`,
      start_time: start,
      end_time: end,
      title: `Draft Clip ${index + 1}`,
      content: recoverySummary,
      virality_score: 85 + (index === 0 ? 3 : 0),
      clip_score: 85 + (index === 0 ? 3 : 0),
      hook: 'Excerpt generated a draft clip while AI analysis was unavailable.',
      summary: recoverySummary,
      reason: 'Recovery mode preserved a complete speaker-led segment when primary AI services were unavailable.',
      face_focus_score: 48,
      isRecovery: true,
    };
  });
}

function createPipelineMonitor() {
  return {
    startedAt: Date.now(),
    stages: {} as Record<string, StageMetric>,
    run: new Set<string>(),
    skipped: new Set<string>(),
    failed: new Set<string>(),
  };
}

function recordStage(
  monitor: ReturnType<typeof createPipelineMonitor>,
  stageKey: string,
  startedAtMs: number,
  status: StageMetric['status'],
  extra: Record<string, any> = {}
) {
  const durationMs = Date.now() - startedAtMs;
  monitor.stages[stageKey] = {
    durationMs,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date().toISOString(),
    status,
    ...extra,
  } as StageMetric;

  if (status === 'success') {
    monitor.run.add(stageKey);
  } else if (status === 'skipped') {
    monitor.skipped.add(stageKey);
  } else {
    monitor.failed.add(stageKey);
  }

  if (durationMs > 2000) {
    console.warn(`[Pipeline] Slow stage detected: ${stageKey} -> ${durationMs}ms`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(attempt: number) {
  const exponential = JOB_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * 1000);
  return Math.min(JOB_RETRY_MAX_MS, exponential + jitter);
}

function isPathInside(parentDir: string, candidatePath: string) {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function shouldCleanupUploadedSource(candidatePath: string) {
  const uploadDir = path.join(process.cwd(), 'temp', 'uploads');
  return isPathInside(uploadDir, candidatePath);
}


export const processVideoJob = async (jobId: string, data: any) => withLogContext({ jobId }, async () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`[Worker]: Processing job ${jobId}`);
  console.log(`[Worker]: Video URL: ${data.videoUrl}`);
  console.log(`[Worker]: Requested clips: ${data.numClips || 3}`);
  console.log(`${'='.repeat(60)}\n`);

  // FFmpeg Health Check before starting
  try {
    const ffmpegBin = getBinaryPath('ffmpeg');
    await new Promise<void>((resolve, reject) => {
      execFile(ffmpegBin, ['-version'], (err) => {
        if (err) {
          reject(new Error(`FFmpeg health check failed: ${err.message}`));
        } else {
          resolve();
        }
      });
    });
    console.log(`[Worker]: FFmpeg binary (${ffmpegBin}) is available and healthy.`);
  } catch (healthErr: any) {
    throw new Error(`CRITICAL STARTUP FAILURE: ${healthErr.message}`);
  }

  // AI Health Check before starting
  const aiService = new AIService();
  const isAiHealthy = await aiService.healthCheck();
  if (!isAiHealthy) {
    console.warn(`[Worker]: AI Health Check ping failed. Pipeline will use heuristic/transcript-energy fallback if needed.`);
  }

  const monitor = createPipelineMonitor();
  let tempDir = '';
  let uploadedSourcePathToCleanup = '';
  let isWaitingRender = false;
  const { EnvironmentInspector } = require('../services/download/EnvironmentInspector');
  const envSnapshot = await EnvironmentInspector.getSnapshot();

  const debugData: Record<string, any> = {
    schema_version: '1.0.0',
    workerId: process.env.RENDER_SERVICE_ID || process.env.HOSTNAME || require('os').hostname(),
    host: {
      hostname: require('os').hostname(),
      pid: process.pid,
      buildSha: process.env.RENDER_GIT_COMMIT || 'local',
      provider: process.env.RENDER ? 'render' : 'local',
      startedAt: new Date().toISOString()
    },
    environment: envSnapshot,
    run_id: jobId,
    timestamp: new Date().toISOString(),
    stages: {},
  };

  let isCancelled = false;
  // Start heartbeat interval to prevent job from being marked as stalled and check for user cancellation
  const heartbeatInterval = setInterval(async () => {
    try {
      const { data: jobRecord, error: fetchError } = await db.getSupabase().from('jobs').select('status').eq('id', jobId).single();
      if (!fetchError && jobRecord?.status === 'cancelled') {
        isCancelled = true;
      } else {
        await db.updateJob(jobId, { heartbeat_at: new Date().toISOString() });
      }
    } catch (err) {
      console.warn(`[Worker Heartbeat]: Failed to send heartbeat for job ${jobId}:`, err);
    }
  }, 20000);

  const checkCancellation = () => {
    if (isCancelled) {
      throw new Error('Job was cancelled by the user.');
    }
  };
  
  let clips: PlannedClip[] = [];
  const { AnalysisCacheService } = require('../services/analysis_cache_service');
  const cacheService = AnalysisCacheService.getInstance();
  const requiredVersions = {
    analysis_version: '3.0',
    ranking_version: '2.1',
    render_version: '1.7',
  };
  let videoHash = '';
  let isCacheHit = false;
  const { VideoMemoryService } = require('../services/video_memory_service');
  const memoryService = VideoMemoryService.getInstance();
  const clipAnalyses = new Map<string, any>();
  let stage6StartedAt = 0;
  let rankingDecision: any = null;
  let orchestrationContext: any = null;
  let recoveryReason: string | undefined;
  let recoveryMode = false;
  let generationMode: 'ai' | 'heuristic' | 'recovery' = 'ai';
  try {
    checkCancellation();
    // Update status to 'processing' with initial 10% progress
    try { await JobStateMachine.transition(db, jobId, JobStatus.PROCESSING, { progress: 10, stage_label: 'Initiating neural workspace & preparing satellite link' }); } catch {}

    let videoUrl = String(data.videoUrl || '');
    const numClips = data.numClips || 3;
    const intent = data.intent || 'viral';
    const avoidSimilarClips = data.avoidSimilarClips || 'balanced'; // 'strict' | 'balanced' | 'explore'
    const durationPolicy: any = data.durationPolicy || {
      targetSec: typeof data.targetDuration === 'number' ? data.targetDuration : undefined,
      minSec: typeof data.minDuration === 'number' ? data.minDuration : (intent === 'storyteller' ? 30 : 15),
      maxSec: typeof data.maxDuration === 'number' ? data.maxDuration : (intent === 'storyteller' ? 75 : 65),
      toleranceSec: 4.0,
      priority: intent === 'storyteller' ? 'story' : intent === 'educational' ? 'insight' : 'hook',
    };
    const targetDuration = durationPolicy.targetSec;
    const minClipDuration = durationPolicy.minSec;
    const maxClipDuration = durationPolicy.maxSec;

    if (/^https?:\/\//i.test(videoUrl)) {
      videoUrl = await assertSafeRemoteVideoUrl(videoUrl);
    }

    // Load previously generated clip memories to avoid similarities
    let existingClipsMemories: any[] = [];
    try {
      const { data: mems } = await db.getSupabase()
        .from('generated_clip_memory')
        .select('start_time, end_time')
        .eq('video_url', videoUrl);
      if (mems) {
        existingClipsMemories = mems;
        console.log(`[Worker]: Loaded ${existingClipsMemories.length} existing clip memories to enforce diversity.`);
      }
    } catch (memErr: any) {
      console.warn('[Worker]: Failed to fetch generated clip memory:', memErr.message);
    }

    // Load historical timeline coverage to avoid overlap and discover new clips (Discovery Mode / Gallery Discovery)
    let excludedZones: { start: number; end: number }[] = [];
    try {
      const { data: coverageMems } = await db.getSupabase()
        .from('video_timeline_coverage')
        .select('start_time, end_time')
        .eq('video_id', videoUrl);
      if (coverageMems) {
        excludedZones = coverageMems.map((m: any) => ({
          start: m.start_time,
          end: m.end_time,
        }));
        console.log(`[Worker]: Loaded ${excludedZones.length} timeline coverage exclusion zones from database.`);
      }
    } catch (memErr: any) {
      console.warn('[Worker]: Failed to fetch timeline coverage exclusion zones:', memErr.message);
    }

    // â”€â”€ Phase 0: Persistent Cache Setup â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const cacheKey = processor.getCacheKey(videoUrl);
    const cacheDir = path.join(process.cwd(), 'temp', 'cache', cacheKey);
    const cachedInputPath = path.join(cacheDir, 'input.mp4');
    const cachedTranscriptionPath = path.join(cacheDir, 'transcription.txt');
    
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

    tempDir = path.join(process.cwd(), 'temp', jobId);
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const inputPath = path.join(tempDir, 'input.mp4');
    const forceDraftMode = process.env.EXCERPT_FORCE_DRAFT_MODE === 'true';
    const userRequestedMode = data.generationMode || 'draft';
    const isDraftMode = forceDraftMode || userRequestedMode === 'draft';
    recoveryReason = undefined;
    recoveryMode = false;
    generationMode = 'ai';

    // ── Phase 1: Recovery / Retrieval ──────────────────────────
    const stage0StartedAt = Date.now();
    try { await JobStateMachine.transition(db, jobId, JobStatus.PROCESSING, { progress: 10 }); } catch {}
    
    // Check if videoUrl is a local file (multer path) or a URL
    const isLocal = fs.existsSync(videoUrl);
    let videoTitle = 'Unknown Video';
    let videoChannel = 'Unknown Channel';
    let heatmap: HeatmapSegment[] = [];

    if (isLocal) {
      console.log(`[Worker]: Local file clone sequence active...`);
      fs.copyFileSync(videoUrl, inputPath);
      if (shouldCleanupUploadedSource(videoUrl)) {
        uploadedSourcePathToCleanup = videoUrl;
      }
      heatmap = readHeatmapFromInfoJson(videoUrl) || readHeatmapFromInfoJson(inputPath) || [];
    } else if (fs.existsSync(cachedInputPath)) {
      console.log(`[Worker]: 🧠 Neural Cache HIT! Reusing source from ${cachedInputPath}`);
      fs.copyFileSync(cachedInputPath, inputPath);
      heatmap = readHeatmapFromInfoJson(cachedInputPath) || [];
    } else {
      console.log(`[Worker]: 🛰️ Satellite Link Active -> Downloading from ${videoUrl}`);
      let dlResult: any;
      try {
        let lastReportedProgress = 10;
        dlResult = await processor.downloadVideo(videoUrl, cachedInputPath, async (percent: number, speed?: string, eta?: string, strategy?: string) => {
          // Monotonic progress model: 10% (start) -> 12% (bytes active) -> 12-40% (progressing)
          let calculatedProgress = 10;
          if (percent > 0) {
            calculatedProgress = Math.min(40, Math.max(12, Math.floor(10 + (percent * 0.3))));
          } else {
            calculatedProgress = Math.max(lastReportedProgress, 11);
          }
          
          const scaledProgress = Math.max(lastReportedProgress, calculatedProgress);
          lastReportedProgress = scaledProgress;
          
          const updatePayload: any = { 
            progress: scaledProgress,
            stage_label: percent > 0 
              ? `Downloading HD source: ${Math.round(percent)}%${speed ? ` (${speed})` : ''}${eta ? ` • ETA ${eta}` : ''}`
              : 'Connecting to video stream & downloading HD source...'
          };
          
          if (speed || eta || strategy) {
            updatePayload.debug_data = {
              ...debugData,
              stage: 'downloading',
              speed,
              eta,
              strategy,
              percent_complete: percent
            };
          }
          
          try { await db.updateJob(jobId, updatePayload); } catch {}
        });
        
        // ── Telemetry: persist download attempt array immediately so dashboard
        //    can surface strategy stats even if job fails later in the pipeline.
        debugData.download = { attempts: dlResult.attempts };
        try {
          await db.updateJob(jobId, {
            performance_metrics: {
              download_attempts: dlResult.attempts,
              download_ms: monitor.stages.stage_0_input?.durationMs ?? null,
            },
          });
        } catch (telErr: any) {
          console.warn('[Worker]: Non-fatal — failed to persist download_attempts early:', telErr.message);
        }
      } catch (dlError: any) {
        if (dlError.attempts) {
          debugData.download = { attempts: dlError.attempts };
          await db.updateJob(jobId, {
            debug_data: debugData,
            performance_metrics: { download_attempts: dlError.attempts },
          });
        }
        const { PipelineError, ErrorCategory } = require('@excerpt/clipping-core');
        throw new PipelineError({
          category: ErrorCategory.DOWNLOAD,
          message: dlError.message || 'All download strategies failed.',
          stage: 'download',
          jobId,
          retryable: false,
          rawError: dlError
        });
      }
      
      // Resolve actual downloaded file path (yt-dlp may merge or adjust extension)
      const resolvedSource = (dlResult?.outputPath && fs.existsSync(dlResult.outputPath))
        ? dlResult.outputPath
        : (fs.existsSync(cachedInputPath) ? cachedInputPath : null);

      if (!resolvedSource) {
        throw new Error(`Download completed but output media file was not found on disk at ${cachedInputPath}`);
      }

      // Copy to job-specific path for FFmpeg stability
      fs.copyFileSync(resolvedSource, inputPath);
      heatmap =
        dlResult?.heatmap ||
        readHeatmapFromInfoJson(resolvedSource) ||
        readHeatmapFromInfoJson(cachedInputPath) ||
        readHeatmapFromInfoJson(inputPath) ||
        [];
      console.log(`[Worker]: 🗄️ Source cached for future Neural Remixes.`);
    }

    // ── Phase 1.5: Strict Post-Download Artifact Validation ─────
    const { MediaProbeService } = require('../services/media/MediaProbeService');
    const mediaArtifact = await MediaProbeService.probeAndValidate(
      inputPath,
      videoUrl,
      isLocal ? 'uploaded_mp4' : 'youtube_url',
      jobId
    );
    console.log(`[Worker]: 🛡️ Download Artifact Verified! Format: ${mediaArtifact.videoCodec}/${mediaArtifact.audioCodec}, Duration: ${mediaArtifact.durationSec.toFixed(2)}s, Dimensions: ${mediaArtifact.width}x${mediaArtifact.height}`);
    
    const videoSize = mediaArtifact.fileSizeBytes;
    console.log(`[Worker]: Vector data ready: ${(videoSize / 1024 / 1024).toFixed(2)} MB`);
    try { await JobStateMachine.transition(db, jobId, JobStatus.PROCESSING, { progress: 15, stage_label: 'Calculating video duration & verifying media stream' }); } catch {}
    const sourceDuration = mediaArtifact.durationSec;
    console.log(`[Worker]: Source duration: ${sourceDuration.toFixed(2)} seconds`);

    // ── Phase 1.6: Publish Content-Addressed Immutable Source Artifact ──
    const { SourceArtifactManager } = require('../services/storage/SourceArtifactManager');
    const sourceManager = SourceArtifactManager.getInstance();
    let sourceManifest: any = null;
    try {
      sourceManifest = await sourceManager.publishSourceArtifact(inputPath, videoUrl);
      console.log(`[Worker]: 🗄️ Immutable source published: ${sourceManifest.storageKey} (Hash: ${sourceManifest.contentHash})`);
      await db.updateJob(jobId, {
        source_hash: sourceManifest.contentHash,
        source_storage_key: sourceManifest.storageKey,
        payload: {
          ...(data as any).payload,
          source_hash: sourceManifest.contentHash,
          source_storage_key: sourceManifest.storageKey,
          source_manifest: sourceManifest,
        }
      });
    } catch (publishErr: any) {
      console.warn(`[Worker]: Non-fatal source publication warning: ${publishErr.message}`);
    }

    // Fetch video metadata for hash generation if possible (falls back safely)
    try {
      if (!isLocal && /^https?:\/\//i.test(videoUrl)) {
        const metadata = await processor.getVideoMetadata(videoUrl);
        videoTitle = metadata.title || videoTitle;
        videoChannel = metadata.channel || videoChannel;
        
        try {
          // Keep a short title for UI display
          const shortTitle = videoTitle.length > 50 ? videoTitle.substring(0, 47) + '...' : videoTitle;
          const updatedPayload = { ...(data as any).payload, title: shortTitle };
          await db.updateJob(jobId, { payload: updatedPayload });
          (data as any).payload = updatedPayload;
        } catch (e) {}
      }
    } catch (metaErr) {
      console.warn('[Worker]: Video metadata lookup failed for hash generation, falling back.');
    }

    let cleanVideoUrl = videoUrl;
    try {
      const u = new URL(videoUrl);
      u.searchParams.delete('si');
      u.searchParams.delete('pp');
      cleanVideoUrl = u.toString();
    } catch (e) {}

    videoHash = cacheService.generateVideoHash(cleanVideoUrl, sourceDuration);
    console.log(`[Worker]: Video hash for caching: ${videoHash}`);

    // Check Cache Hit
    const cacheHit = await cacheService.getCache(videoHash, requiredVersions);
    let cachedClips: PlannedClip[] = [];
    if (cacheHit.rawAnalysis && cacheHit.candidateMoments) {
      console.log(`[Worker]: ðŸ§  Neural Cache HIT! Reusing cached video analysis for video hash: ${videoHash}`);
      isCacheHit = true;
      clips = cacheHit.candidateMoments;
      // We will copy cached values and bypass heavy generation stages
    }

    recordStage(monitor, 'stage_0_input', stage0StartedAt, 'success');
    debugData.stages.stage_0 = {
      source_duration_sec: Number(sourceDuration.toFixed(2)),
      execution_time_ms: monitor.stages.stage_0_input.durationMs,
      heatmap_segments_count: heatmap.length,
    };

    // â”€â”€ Step 1: Transcription Retrieval â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const stage1StartedAt = Date.now();
    let transcriptionText = '';
    let segments: any[] = [];
    let words: WordInfo[] = [];
    let pipelineContext: PipelineContext = createDefaultContext(jobId);
    let perceptionSnapshot: PerceptionSnapshot | null = null;

    if (cacheHit.rawAnalysis && cacheHit.candidateMoments) {
      console.log(`[Worker]: Bypassing analysis stages due to cache hit.`);
      transcriptionText = cacheHit.rawAnalysis.transcript || '';
      segments = cacheHit.rawAnalysis.segments || [];
      words = cacheHit.rawAnalysis.words || [];
      pipelineContext.category = cacheHit.rawAnalysis.category || { category: 'podcast', confidence: 1.0, fallback_used: true, signals: {} };
      clips = cacheHit.candidateMoments;

      // Persist canonical PerceptionSnapshot on cache hit so stage-scoped re-renders still have perception.v1.json
      try {
        perceptionSnapshot = buildCanonicalPerceptionSnapshot({
          cacheKey: videoHash ? `perception:${videoHash}:v1` : `perception:${jobId}:v1`,
          sourceHash: videoHash || '',
          mediaArtifact,
          vigGraph: null,
          transcriptionText,
          segments,
          words: words || [],
        });
        const perceptionStorageKey = `jobs/${jobId}/perception.v1.json`;
        const snapshotBuf = Buffer.from(JSON.stringify(perceptionSnapshot), 'utf8');
        await storage.uploadStream(Readable.from(snapshotBuf), perceptionStorageKey, 'application/json', snapshotBuf.byteLength);
        (debugData as any).perception_storage_key = perceptionStorageKey;
      } catch (cacheSnapErr: any) {
        console.warn(`[Worker]: Non-fatal cache-hit perception persistence warning:`, cacheSnapErr?.message);
      }
    } else {
      // Execute normal analysis and ranking sequence

      if (!forceDraftMode) {
        try {
          let validCacheLoaded = false;
          if (fs.existsSync(cachedTranscriptionPath)) {
            try {
              const cachedData = JSON.parse(fs.readFileSync(cachedTranscriptionPath, 'utf8'));
              const parsedGraph = typeof cachedData.graph === 'string' ? JSON.parse(cachedData.graph) : cachedData.graph;
              const candidateText = cachedData.text || (parsedGraph?.transcript ? parsedGraph.transcript.map((s: any) => s.text).join(' ') : '');
              const candidateSegments = cachedData.segments || (parsedGraph?.transcript ? parsedGraph.transcript.map((s: any) => ({ text: s.text, start: s.start, end: s.end, speaker: s.speaker })) : []);

              if (candidateText && candidateText.trim().length > 0 && candidateSegments.length > 0) {
                console.log(`[Worker]: 🧠 Semantic Cache HIT! Loading existing transcription.`);
                transcriptionText = candidateText;
                segments = candidateSegments;
                words = cachedData.words && Array.isArray(cachedData.words) && cachedData.words.length > 0
                  ? cachedData.words
                  : (parsedGraph?.transcript ? parsedGraph.transcript.flatMap((s: any) => s.words || []) : []);
                console.log(`[Worker]: Restored ${segments.length} segments and ${words.length} word timestamps from semantic cache.`);
                validCacheLoaded = true;
              } else {
                console.warn(`[Worker]: Semantic cache at ${cachedTranscriptionPath} has empty text/segments. Invalidating.`);
                try { fs.unlinkSync(cachedTranscriptionPath); } catch {}
              }
            } catch (cacheErr: any) {
              console.warn(`[Worker]: Failed to read semantic cache: ${cacheErr.message}. Invalidating.`);
              try { fs.unlinkSync(cachedTranscriptionPath); } catch {}
            }
          }

          if (!validCacheLoaded) {
          await JobStateMachine.transition(db, jobId, JobStatus.TRANSCRIBING, { progress: 20, stage_label: 'Extracting audio & preparing analysis frames' });
          console.log(`[Worker]: 🌪️ Groq / Neural Decode & Spatial Graph Build START...`);
          const graphBuildStart = Date.now();

          // Heartbeat: write substage to DB every 30s so ops can see where we are
          const transcriptionHeartbeat = setInterval(async () => {
            const elapsedSec = Math.round((Date.now() - graphBuildStart) / 1000);
            try {
              await db.updateJob(jobId, { stage_label: `Transcription in progress (${elapsedSec}s elapsed)` });
              console.log(`[Worker]: [TRANSCRIPTION_HEARTBEAT] jobId=${jobId} elapsed=${elapsedSec}s`);
            } catch {}
          }, 30_000);

          // Hard timeout — 5 minutes on the full graph build
          const GRAPH_BUILD_TIMEOUT_MS = 5 * 60 * 1000;
          let graph: any;
          try {
            graph = await Promise.race([
              graphBuilderService.build(inputPath, sourceDuration),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(`TRANSCRIPTION_TIMEOUT: graphBuilderService.build exceeded ${GRAPH_BUILD_TIMEOUT_MS / 1000}s`)), GRAPH_BUILD_TIMEOUT_MS)
              )
            ]);
          } finally {
            clearInterval(transcriptionHeartbeat);
          }

          const graphBuildMs = Date.now() - graphBuildStart;
          console.log(`[Worker]: [TRANSCRIPTION_COMPLETE] jobId=${jobId} durationMs=${graphBuildMs} transcriptSegments=${graph?.transcript?.length ?? 0}`);
          await db.updateJob(jobId, { stage_label: `Transcription complete (${Math.round(graphBuildMs / 1000)}s)`, progress: 40 });

          pipelineContext.vig = graph;

          console.log(`[Worker]: 🧠 Distilling VIG into Causal Event Graph...`);
          const eventGraph = eventGraphBuilder.build(graph);
          pipelineContext.eventGraph = eventGraph;

          console.log(`[Worker]: 📖 Story Builder reasoning over Event Graph...`);
          const storyGraph = await storyBuilderService.buildStoryGraph(graph, eventGraph);
          pipelineContext.storyGraph = storyGraph;

          console.log(`[Worker]: 🎬 Generating Candidates & Executing Critic...`);
          const contentShape: ContentShape =
            intent === 'storyteller' ? 'story'
            : (intent === 'educational' ? 'tutorial' : 'insight');
          const platformCap: PlatformDurationCap | undefined =
            (data as any)?.aspectRatio === '1920-1080' ? 'landscape_long' : undefined;
          const visualEvents = Array.isArray(graph?.visual)
            ? graph.visual.map((v: any) => ({ timestampSec: Number(v.timestamp ?? v.time ?? 0), score: Number(v.score ?? v.saliency ?? 0.5), label: v.label || v.type }))
            : [];
          const audioPeaks = Array.isArray(graph?.audio)
            ? graph.audio.map((a: any) => ({ timestampSec: Number(a.timestamp ?? a.time ?? 0), score: Number(a.energy ?? a.score ?? 0.5) }))
            : [];

          for (const story of storyGraph.stories) {
            candidateGenerator.generateCandidates(story, {
              contentShape,
              platformCap,
              sourceDurationSec: sourceDuration,
              visualEvents,
              audioPeaks,
            });
            
            // Filter candidates using Critic
            story.candidate_ranges = story.candidate_ranges.filter(candidate => {
              const criticResult = criticEngine.evaluateCandidate(candidate, story, graph);
              if (!criticResult.approved) {
                console.log(`[Critic]: Rejected candidate for story ${story.id} - ${criticResult.reason}`);
                return false;
              }
              return true;
            });
          }

          console.log(`[Worker]: 🏆 Ranking Final Story Candidates (TikTok Persona)...`);
          const rankedCandidates = await personaRankingEngine.rank(storyGraph.stories, 'TikTok');
          pipelineContext.rankedCandidates = rankedCandidates;

          // Backwards compatibility for existing tools
          transcriptionText = graph.transcript.map((s: any) => s.text).join(' ');
          segments = graph.transcript.map((s: any) => ({
            text: s.text,
            start: s.start,
            end: s.end,
            speaker: s.speaker
          }));
          words = graph.transcript
            .flatMap((s: any) => s.words || [])
            .filter((w: any) => w && typeof w.start === 'number' && typeof w.end === 'number') as any;

          // Serialize and cache the pipeline context for future bypassing only if non-empty
          if (transcriptionText && transcriptionText.trim().length > 0 && segments.length > 0) {
            const cacheData = {
              graph,
              words,
              eventGraph,
              storyGraph,
              rankedCandidates
            };
            fs.writeFileSync(cachedTranscriptionPath, JSON.stringify(cacheData, null, 2));
          }

        }
      } catch (transcriptionError: any) {
        // ── Structured transcription failure recording ──────────────────────
        const errorCode = transcriptionError.transcriptionErrorCode || 'TRANSCRIPTION_FAILED';
        // Prefer the richer telemetry attached by TranscriptionService if present
        const transcriptionTelemetry = transcriptionError.telemetry ?? {
          provider: 'groq',
          model: 'whisper-large-v3-turbo',
          outcome: errorCode,
          error_message: transcriptionError.message?.slice(0, 500),
          http_status: transcriptionError.httpStatus ?? null,
          retryable: transcriptionError.retryable !== false,
          recorded_at: new Date().toISOString(),
        };
        console.warn(`[Worker]: [TRANSCRIPTION_FAILURE] code=${errorCode} retryable=${transcriptionError.retryable !== false} requestId=${transcriptionTelemetry.providerRequestId ?? 'none'} jobId=${jobId}`);
        try {
          await db.updateJob(jobId, { transcription_telemetry: transcriptionTelemetry } as any);
        } catch {}

        // ── Recovery gate ───────────────────────────────────────────────────
        // Timeout / provider-unavailable / circuit-open errors re-throw so the
        // existing exponential backoff handles them. Only opt in to heuristic
        // fallback via EXCERPT_TRANSCRIPTION_ALLOW_RECOVERY=true.
        const isRetryableProviderError = [
          'TRANSCRIPTION_TIMEOUT',
          'WORKER_SHUTDOWN',
          'WHISPER_UNAVAILABLE',
          'WHISPER_HTTP_ERROR',
          'CIRCUIT_OPEN',
        ].some(code => errorCode.startsWith(code) || transcriptionError.message?.includes(code));

        if (isRetryableProviderError && !TRANSCRIPTION_ALLOW_RECOVERY) {
          console.error(`[Worker]: [TRANSCRIPTION_HARD_FAIL] errorCode=${errorCode} — re-throwing for retry (set EXCERPT_TRANSCRIPTION_ALLOW_RECOVERY=true to enable draft fallback).`);
          throw transcriptionError;
        }

        recoveryMode = true;
        recoveryReason = transcriptionError.message;
        await JobStateMachine.transition(db, jobId, JobStatus.RECOVERING, { progress: 35 });
        console.warn(`[Worker]: Transcription unavailable (${errorCode}). Switching to draft clip recovery mode.`);
      }
    } else {
      recoveryReason = 'Draft mode forced for local/offline verification.';
      await JobStateMachine.transition(db, jobId, JobStatus.RECOVERING, { progress: 35 });
      console.warn(`[Worker]: Draft mode forced. Skipping transcription and AI analysis.`);
    }

    // Save transcription to database if it's new or updated
    if (transcriptionText) {
      try {
        // Collect stage-level timing from the graph build for structured metrics
        const graphResult = pipelineContext.vig;
        const transcriptionTelemetry = (graphResult as any)?._transcriptionTelemetry;
        await db.updateJob(jobId, {
          transcription: transcriptionText,
          transcription_status: 'completed',
          progress: 40,
          // Persist structured telemetry from the successful call if available
          ...(transcriptionTelemetry ? { transcription_telemetry: transcriptionTelemetry } : {}),
        } as any);
        console.log(`[Worker]: Transcription state synchronized with DB.`);
      } catch (dbError: any) {
        console.warn(`[Worker]: Failed to save transcription to DB: ${dbError.message}`);
      }
    }
    recordStage(
      monitor,
      'stage_1_transcript',
      stage1StartedAt,
      transcriptionText ? 'success' : 'skipped',
      {
        fallback_used: !transcriptionText,
        error: recoveryReason,
      }
    );
    debugData.stages.stage_1 = {
      transcript_available: Boolean(transcriptionText),
      segment_count: segments.length,
      execution_time_ms: monitor.stages.stage_1_transcript.durationMs,
      fallback_used: !transcriptionText,
    };

    // â”€â”€ Stage 1.5: Category Intelligence Engine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // Classifies video content type (podcast, football, cricket, etc.) so that
    // downstream stages can apply category-appropriate detection adapters.
    // Gated by EXCERPT_MULTIMODAL_ENABLED=true. Fails gracefully to 'podcast'.
    const stage15StartedAt = Date.now();
    // pipelineContext already instantiated above
    pipelineContext.transcript = transcriptionText;
    pipelineContext.transcriptSegments = segments;
    pipelineContext.words = words;
    pipelineContext.duration = sourceDuration;
    if (isMultiModalEnabled('classifier') && !isDraftMode) {
      try {
        const categoryResult = await categoryClassifier.classify(
          transcriptionText,
          inputPath,
          /* skipVisual */ process.env.EXCERPT_SKIP_VISUAL_CLASSIFIER === 'true'
        );
        pipelineContext.category = categoryResult;
        console.log(
          `[Stage 1.5]: Category â†’ '${ categoryResult.category }' (confidence: ${(categoryResult.confidence * 100).toFixed(1)}%${ categoryResult.fallback_used ? ' â€” fallback used' : '' })`
        );
      } catch (classifierError: any) {
        console.warn(`[Stage 1.5]: Classifier error (non-fatal, using podcast default): ${classifierError.message}`);
        pipelineContext.category.signals.transcript_signal = `error: ${classifierError.message}`;
      }
    } else {
      console.log(`[Stage 1.5]: Skipped (EXCERPT_MULTIMODAL_ENABLED not set).`);
    }
    pipelineContext.executionTimes.classifier = Date.now() - stage15StartedAt;
    debugData.stages.stage_1_5 = {
      enabled: isMultiModalEnabled('classifier'),
      category: pipelineContext.category.category,
      confidence: pipelineContext.category.confidence,
      fallback_used: pipelineContext.category.fallback_used,
      signals: pipelineContext.category.signals,
      execution_time_ms: pipelineContext.executionTimes.classifier,
    };

    // â”€â”€ Step 2: AI Detection (Burst Decode Sequence) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const stage3StartedAt = Date.now();
    try { await JobStateMachine.transition(db, jobId, JobStatus.DETECTING_CLIPS, { progress: 50 }); } catch {}
    console.log(`[SYNC] Llama-3.3 / AI Detection START -> Finding viral moments (Burst Sequence)...`);
    
    clips = [];
    let heuristicCandidates: PlannedClip[] = [];
    let isV2PipelineUsed = false;

    const audioEnergy = Array.isArray(pipelineContext.vig?.audio)
      ? pipelineContext.vig.audio.map((a: any) => ({
          second: Number(a.time) || 0,
          energy: Number(a.energy) || 0,
        }))
      : [];
    const signalSummaryText =
      sourceDuration > 0 && (audioEnergy.length > 0 || heatmap.length > 0)
        ? buildOneSecondSignalTimeline({
            durationSec: sourceDuration,
            audioEnergy,
            heatmap,
          }).summaryText
        : '';

    // Check if category is a sports/vlog/reaction category
    const isV2Category =
      pipelineContext.category.category !== 'podcast' &&
      pipelineContext.category.category !== 'interview' &&
      pipelineContext.category.category !== 'tutorial' &&
      pipelineContext.category.category !== 'documentary';

    if (isMultiModalEnabled('event_engine') && isV2Category && !isDraftMode) {
      if (pipelineContext.category.category === 'football') {
        console.log(`[Worker]: Category is 'football'. Initiating strict Football Boundary Ownership sequence...`);
        try {
          const orchestrator = IntelligenceOrchestrator.getInstance();
          const payload = { videoPath: inputPath, transcript: transcriptionText };
          
          const eventRes = await orchestrator.runSingle('football_events', payload, tempDir);
          let candidates = eventRes.data?.candidates || [];
          
          if (candidates.length > 0) {
            const storyRes = await orchestrator.runSingle('football_story', { ...payload, candidates }, tempDir, { football_events: eventRes });
            const scoreboardRes = await orchestrator.runSingle('scoreboard', { ...payload, candidates }, tempDir);
            const tensionRes = await orchestrator.runSingle('tension_curve', { ...payload, candidates }, tempDir);
            
            const outcomeRes = await orchestrator.runSingle('story_outcome', { ...payload, candidates }, tempDir, {
              football_events: eventRes,
              football_story: storyRes,
              scoreboard: scoreboardRes,
              tension_curve: tensionRes
            });
            let policyCandidates = outcomeRes.data?.story_candidates || candidates;

            const boundaryRes = await orchestrator.runSingle('boundary_optimizer', { ...payload, story_candidates: policyCandidates }, tempDir, {
              story_outcome: outcomeRes
            });
            
            candidates = boundaryRes.data?.optimized_candidates || policyCandidates;
          }

          if (candidates && candidates.length > 0) {
            isV2PipelineUsed = true;
            generationMode = 'ai';
            console.log(`[Worker]: Football intelligence yielded ${candidates.length} candidates. Calling LLM for title/description refinement...`);
            
            clips = await aiService.detectClips(
              transcriptionText,
              videoUrl,
              numClips,
              candidates,
              'football',
              excludedZones,
              undefined,
              signalSummaryText || undefined
            );
          } else {
            console.log(`[Worker]: Football intelligence yielded 0 candidates. Falling back...`);
          }
        } catch (v2Error: any) {
          console.error(`[Worker]: Football Boundary Ownership pipeline failed. Falling back...`, v2Error);
        }
      } else {
        console.log(`[Worker]: Category is '${pipelineContext.category.category}'. Initiating V2 Multi-Modal event detection pipeline...`);
        try {
          // 1-4. Run independent V2 detectors concurrently with bounded concurrency (max 3),
          // ensuring commentaryEmotion is awaited before downstream consumers read pipelineContext.
          const orchestration = await runV2DetectorsConcurrently(
            [
              {
                name: 'crowdExcitement',
                run: () => crowdExcitementEngine.generateTimeline(inputPath, pipelineContext),
              },
              {
                name: 'commentaryEmotion',
                run: () =>
                  process.env.EXCERPT_NEXUS_COMMENTARY_EMOTION === 'true'
                    ? commentaryEmotionEngine.analyze(inputPath, pipelineContext)
                    : Promise.resolve({ skipped: true }),
              },
              {
                name: 'replay',
                run: () => replayDetector.detect(inputPath, pipelineContext),
              },
              {
                name: 'celebration',
                run: () => celebrationDetector.detect(inputPath, pipelineContext),
              },
            ],
            3
          );

          debugData.stages.stage_2_detectors = orchestration;
          const celEvents = orchestration.results.celebration?.status === 'fulfilled'
            ? orchestration.results.celebration.value
            : [];

          // 5. Run main Event Engine (after independent detectors are awaited)
          const detectedEvents = await eventEngine.detect(inputPath, pipelineContext);

          // Merge pose celebrations into events
          if (Array.isArray(celEvents) && celEvents.length > 0) {
            pipelineContext.events = [...pipelineContext.events, ...celEvents];
            // Sort chronologically
            pipelineContext.events.sort((a, b) => a.start - b.start);
          }

          // 6. Wow moment engine
          const wowMoments = wowMomentEngine.generateWowMoments(pipelineContext);

          // 6.5. Situation Engine (Phase 2)
          const { situationEngine } = require('../services/intelligence/SituationEngine');
          situationEngine.process(pipelineContext);

          // 6.6. Emotion, Tension & Editorial Preference Engines (Phase 4 & 5)
          const { emotionEngine } = require('../services/intelligence/EmotionEngine');
          const { tensionEngine } = require('../services/intelligence/TensionEngine');
          const { narrativeEngine } = require('../services/intelligence/NarrativeEngine');
          const { editorialPreferenceEngine } = require('../services/intelligence/EditorialPreferenceEngine');
          const { replaySequenceEngine } = require('../services/intelligence/ReplaySequenceEngine');
          const { clipQualityEngine } = require('../services/intelligence/ClipQualityEngine');
          
          emotionEngine.process(pipelineContext);
          tensionEngine.process(pipelineContext);
          replaySequenceEngine.process(pipelineContext); // Phase 8
          narrativeEngine.process(pipelineContext);
          editorialPreferenceEngine.process(pipelineContext);
          clipQualityEngine.evaluateClips(pipelineContext); // Phase 9

          // Fix 6: Filter low-confidence events before committing V2 path.
          // Threshold is centralised in features.ts as MIN_QUALIFYING_EVENT_CONFIDENCE.
          const qualifyingV2Events = pipelineContext.events.filter((e: any) => (e.confidence ?? 0) >= MIN_QUALIFYING_EVENT_CONFIDENCE);
          if (qualifyingV2Events.length > 0) {
            isV2PipelineUsed = true;
            generationMode = 'ai';
            console.log(`[Worker]: V2 event pipeline detected ${qualifyingV2Events.length} qualifying events (of ${pipelineContext.events.length} total). Mapping to PlannedClips...`);
            
            // Map events to PlannedClip structure and deduplicate by boundary
            const uniqueClips: any[] = [];
            
            qualifyingV2Events.forEach((event, idx) => {
              const boundary = smartBoundaryEngine.computeBoundary(event, pipelineContext);
              
              // Skip if we already have a clip with roughly the same semantic boundary
              const isDuplicate = uniqueClips.some(c => Math.abs(c.start_time - boundary.start) < 2.0);
              if (!isDuplicate) {
                const clipId = `v3-story-${idx}-${crypto.randomBytes(3).toString('hex')}`;
                uniqueClips.push({
                  id: clipId,
                  start_time: boundary.start,
                  end_time: boundary.end,
                  title: `${event.type.charAt(0).toUpperCase() + event.type.slice(1)} Story Sequence`,
                  content: `V3 Story Engine extracted narrative sequence resolving around a ${event.type}.`,
                  virality_score: Math.min(97, Math.max(82, Math.round(80 + (event.confidence || 0.8) * 16))),
                  clip_score: Math.min(97, Math.max(82, Math.round(80 + (event.confidence || 0.8) * 16))),
                  reason: `StoryGraph Engine mapped semantic boundaries from buildup to reaction.`,
                  isRecovery: false,
                });
              }
            });
            clips = uniqueClips;

            // Phase 5 Persistence: Fire and forget
            const { databasePersistenceEngine } = require('../services/intelligence/DatabasePersistenceEngine');
            const { storyGraphEngine } = require('../services/intelligence/StoryGraphEngine');
            const graph = storyGraphEngine.buildGraph(pipelineContext);
            databasePersistenceEngine.saveIntelligence(pipelineContext, graph, jobId);
          } else {
            console.log(`[Worker]: V2 event pipeline detected 0 events. Falling back to V1 transcript pipeline...`);
          }
        } catch (v2Error: any) {
          console.error(`[Worker]: V2 Multi-Modal pipeline failed. Falling back to V1 transcript pipeline...`, v2Error);
        }
      }
    }

    if (!isV2PipelineUsed) {
      if (segments.length > 0) {
        try {
          heuristicCandidates = fallbackClipService.detectClips({
            segments,
            videoUrl,
            numClips: Math.min(Math.max(numClips * 3, 4), 8),
            totalDuration: sourceDuration,
            excludedZones,
            minDurationSec: minClipDuration,
            maxDurationSec: maxClipDuration,
          });
        } catch (candidateError: any) {
          console.warn(`[Worker]: Candidate preselection unavailable: ${candidateError.message}`);
        }
      }

      if (!recoveryMode && transcriptionText.trim()) {
        try {
          clips = await aiService.detectClips(
            transcriptionText,
            videoUrl,
            numClips,
            heuristicCandidates,
            intent as any,
            excludedZones,
            { minDuration: minClipDuration, maxDuration: maxClipDuration, targetDuration },
            signalSummaryText || undefined
          );
          if (Array.isArray(clips) && clips.length >= 3) {
            try {
              clips = await aiService.rerankFinalistsHeadToHead(clips as any, intent || 'viral');
            } catch (rerankErr: any) {
              console.warn(`[Worker]: Head-to-head rerank skipped: ${rerankErr.message}`);
            }
          }
        } catch (aiError: any) {
          recoveryReason = aiError.message;
          console.warn(`[Worker]: AI Detection jitter detected. Attempting transcript-guided fallback...`);
          await JobStateMachine.transition(db, jobId, JobStatus.RECOVERING, {
            progress: 55,
            generation_mode: 'heuristic',
          });

          try {
            clips = heuristicCandidates.length > 0
              ? heuristicCandidates.slice(0, numClips)
              : fallbackClipService.detectClips({
                  segments,
                  videoUrl,
                  numClips,
                  totalDuration: sourceDuration,
                  excludedZones,
                  minDurationSec: minClipDuration,
                  maxDurationSec: maxClipDuration,
                });
            generationMode = 'heuristic';
            recoveryMode = false;
            console.log(`[Worker]: Heuristic fallback active. Generated ${clips.length} transcript-guided clip plans.`);
          } catch (fallbackError: any) {
            recoveryMode = true;
            generationMode = 'recovery';
            const fallbackReason = fallbackError?.message
              ? `${recoveryReason} Heuristic fallback failed: ${fallbackError.message}`
              : recoveryReason;
            recoveryReason = fallbackReason;
            console.warn(`[Worker]: Heuristic fallback unavailable. Initiating Neural Recovery...`);
            await JobStateMachine.transition(db, jobId, JobStatus.RECOVERING, {
              progress: 55,
              generation_mode: 'recovery',
            });
          }
        }
      }

      if (recoveryMode) {
        generationMode = 'recovery';
        clips = buildRecoveryClips(sourceDuration, numClips);
        console.log(`[Worker]: Recovery mode active. Generated ${clips.length} draft clip plans.`);
      }
    }

    // Evaluate Multi-Scale Narrative Story Arcs (30s / 60s / 90s)
    const multiScaleArcs = (words && words.length > 0)
      ? storyEngine.evaluateMultiScaleArcs(words as any, sourceDuration)
      : [];
    if (multiScaleArcs.length > 0) {
      console.log(`[Worker]: Evaluated ${multiScaleArcs.length} Multi-Scale Candidate Arcs:`);
      multiScaleArcs.forEach((c, idx) => {
        console.log(`   [Arc #${idx + 1}] ${c.scaleType} (${c.durationSec}s) -> ${c.recommendedPlatform} (Score: ${c.narrativeScore}%)`);
      });
    }

    // Coherence Guard & Whisper Hallucination Scrubbing
    if (words && words.length > 0) {
      const prevWordCount = words.length;
      words = coherenceGuard.scrubHallucinations(words as any) as any;
      if (words.length !== prevWordCount) {
        console.log(`[Worker]: ContextCoherenceGuard scrubbed ${prevWordCount - words.length} hallucinated word repetitions.`);
      }
    }

    // Align all detected clips to natural speech & visual scene boundaries via Canonical BoundaryPlanner
    if (words && words.length > 0) {
      console.log(`[Worker]: Tokenizing semantic units and generating canonical boundaries with BoundaryPlanner...`);
      const detectedCategory = (pipelineContext?.category?.category || 'default').toLowerCase();
      const profile = (detectedCategory.includes('podcast') || detectedCategory.includes('talk'))
        ? STANDARD_BOUNDARY_PROFILES.podcast
        : (detectedCategory.includes('interview') ? STANDARD_BOUNDARY_PROFILES.interview
        : (detectedCategory.includes('sport') || detectedCategory.includes('football') ? STANDARD_BOUNDARY_PROFILES.sports
        : (detectedCategory.includes('tutorial') || detectedCategory.includes('code') ? STANDARD_BOUNDARY_PROFILES.tutorial
        : (detectedCategory.includes('vlog') ? STANDARD_BOUNDARY_PROFILES.vlog : STANDARD_BOUNDARY_PROFILES.default))));

      const semanticUnits = SemanticUnitTokenizer.tokenize(words as any, segments, { minSentenceBreakMs: profile.sentenceBreakPauseMs });

      // Construct authoritative PerceptionSnapshot from real MediaProbe metadata, VIG & AudioEvents
      const vigGraph = pipelineContext.vig;
      perceptionSnapshot = buildCanonicalPerceptionSnapshot({
        cacheKey: videoHash ? `perception:${videoHash}:v1` : `perception:${jobId}:v1`,
        sourceHash: videoHash || '',
        mediaArtifact,
        vigGraph,
        transcriptionText,
        segments,
        words: words || [],
      });

      // Persist authoritative PerceptionSnapshot artifact with deterministic evidence checksum
      const perceptionStorageKey = `jobs/${jobId}/perception.v1.json`;
      try {
        const canonicalPayload = JSON.stringify({
          source: perceptionSnapshot.source,
          transcript: perceptionSnapshot.transcript,
          scenes: perceptionSnapshot.scenes,
          speakers: perceptionSnapshot.speakers,
        });
        const perceptionChecksum = crypto.createHash('sha256').update(canonicalPayload).digest('hex');
        const snapshotBuf = Buffer.from(JSON.stringify({ ...perceptionSnapshot, checksum: perceptionChecksum }), 'utf8');
        await storage.uploadStream(Readable.from(snapshotBuf), perceptionStorageKey, 'application/json', snapshotBuf.byteLength);
        (debugData as any).perception_storage_key = perceptionStorageKey;
        (debugData as any).perception_checksum = perceptionChecksum;
        (debugData as any).perception_schema_version = perceptionSnapshot.schemaVersion;
        (debugData as any).source_hash = videoHash || null;
        await db.updateJob(jobId, { debug_data: debugData });
      } catch (snapErr: any) {
        console.warn(`[Worker]: Failed to persist PerceptionSnapshot for ${jobId}:`, snapErr?.message);
      }

      console.log(`[Worker]: Evaluating ${clips.length} clips with EditorialPlanEvaluator, BoundaryPlanner & SceneCutSnapper...`);
      const evaluatedClips = await Promise.all(clips.map(async (clip) => {
        // 1. Phase A: Counterfactual Editorial Evaluation (in-memory, candidate-dependent)
        const editorialPlan = editorialPlanEvaluator.evaluateCandidate(
          clip.id,
          clip.start_time,
          clip.end_time,
          words as any
        );

        if (!editorialPlan.accepted) {
          console.warn(`[Worker]: Candidate ${clip.id} rejected by EditorialPlan: ${editorialPlan.rejectionReason}`);
          return null;
        }

        const winning = editorialPlan.winningVariant;
        let startCandidate = winning.startSec;
        let endCandidate = winning.endSec;

        // 2. Canonical BoundaryPlanner (Soft Target Window + Silence Landings + Zero-Truncation)
        // Derive target from semantic intent using duration profile targets.
        // User targetDuration > semantic variant target (hook / story) > editorial duration window.
        const editorialDuration = endCandidate - startCandidate;
        const endQuality = winning.end_boundary_quality;
        let targetDur: number;
        if (targetDuration && targetDuration > 0) {
          // User-specified override: respect the exact requested duration.
          targetDur = Math.max(minClipDuration, Math.min(targetDuration, maxClipDuration));
        } else if (winning.variantId === 'hook_adjusted') {
          // Hook clips: compact, punchy opening thesis — prefer hookTargetSec (~22s).
          targetDur = Math.min(editorialDuration, Math.max(minClipDuration, DURATION_PROFILE_TARGETS.hookTargetSec));
        } else if (winning.variantId === 'payoff_extended' || endQuality === 'extended_resolution') {
          // Resolution / full-arc stories need the complete narrative — prefer storyTargetSec (~55s).
          targetDur = Math.max(minClipDuration, Math.min(editorialDuration, DURATION_PROFILE_TARGETS.storyTargetSec));
        } else {
          // Default: stay close to the AI's editorial window.
          targetDur = Math.max(minClipDuration, Math.min(editorialDuration, maxClipDuration));
        }

        // Ingest visual scene cuts into perceptionSnapshot as candidate evidence
        let detectedSceneCuts: any[] = [];
        try {
          const searchWindowStart = Math.max(0, startCandidate - 1.0);
          const searchWindowDur = Math.max(1.0, (endCandidate - startCandidate) + 2.0);
          detectedSceneCuts = await sceneSnapper.detectSceneCuts(inputPath, searchWindowStart, searchWindowDur, profile.sceneCutThreshold ?? 0.30);
        } catch (sceneErr: any) {
          console.warn(`[Worker]: Scene cut detection skipped for candidate ${clip.id}: ${sceneErr.message}`);
        }

        const baseSceneEvents = Array.isArray(perceptionSnapshot?.scenes?.events)
          ? perceptionSnapshot!.scenes.events
          : [];
        const localSceneEvents = detectedSceneCuts.map(c => ({
          startSec: c.timestampSec,
          endSec: c.timestampSec,
          score: c.score,
        }));
        const mergedSceneEvents = [...baseSceneEvents, ...localSceneEvents].sort((a, b) => a.startSec - b.startSec);

        const clipPerceptionSnapshot: PerceptionSnapshot = {
          ...(perceptionSnapshot || {}),
          schemaVersion: perceptionSnapshot?.schemaVersion || '1.0.0',
          cacheKey: perceptionSnapshot?.cacheKey || `perception_${clip.id}`,
          scenes: {
            events: mergedSceneEvents,
          },
        } as PerceptionSnapshot;

        const canonicalBoundary = BoundaryPlanner.planBoundary(
          { startSec: startCandidate, endSec: endCandidate, targetDurationSec: targetDur },
          clipPerceptionSnapshot,
          semanticUnits,
          {
            profile,
            durationPolicy,
            targetDurationSec: targetDur,
            preferredWindowMarginSec: durationPolicy.toleranceSec ?? 4.0,
            minDurationSec: durationPolicy.minSec,
            softMaxDurationSec: durationPolicy.maxSec,
            hardMaxDurationSec: durationPolicy.hardMaxSec ?? Math.max(durationPolicy.maxSec, 60.0),
          }
        );

        // Canonical Boundary is locked — downstream stages may validate, but must not mutate
        const finalStart = canonicalBoundary.startSec;
        const finalEnd = canonicalBoundary.endSec;
        (clip as any).durationFitScore = canonicalBoundary.durationFitScore;

        // 4. Multi-Scale Narrative Mapping
        const clipDuration = finalEnd - finalStart;
        const scaleType = clipDuration <= 35 ? '30s_hook' : clipDuration <= 70 ? '60s_story' : '90s_insight';
        const matchedArc = multiScaleArcs.find(a => a.scaleType === scaleType) || multiScaleArcs[0];

        const sceneCutTelemetry = (canonicalBoundary.startSnappedTo === 'visual_cut' || canonicalBoundary.endSnappedTo === 'visual_cut')
          ? {
              snapped: true,
              startCut: canonicalBoundary.startSnappedTo === 'visual_cut',
              endCut: canonicalBoundary.endSnappedTo === 'visual_cut',
              startSec: finalStart,
              endSec: finalEnd,
            }
          : null;

        return {
          ...clip,
          start_time: finalStart,
          end_time: finalEnd,
          canonical_boundary: canonicalBoundary,
          scale_type: scaleType,
          recommended_platform: matchedArc ? matchedArc.recommendedPlatform : 'TikTok / Shorts',
          editorial_plan: {
            winning_variant: winning.variantId,
            hook_score: winning.hookScore,
            payoff_score: winning.payoffScore,
            coherence_score: winning.coherenceScore,
            composite_score: winning.compositeScore,
            explanation: winning.explanation,
          },
          scene_cut_snapped: sceneCutTelemetry,
        };
      }));

      // Filter rejected candidates; fallback to raw clips only if every candidate failed
      const acceptedClips = evaluatedClips.filter((c): c is NonNullable<typeof c> => c !== null);
      clips = acceptedClips.length > 0 ? acceptedClips : clips;
    } else if (segments.length > 0) {
      console.log(`[Worker]: Aligning ${clips.length} clips with transcript boundaries...`);
      clips = clips.map(clip => {
        const snapped = snapToSegmentBoundary(
          clip.start_time * 1000,
          clip.end_time * 1000,
          segments.map(s => ({ start_ms: s.start * 1000, end_ms: s.end * 1000, text: s.text }))
        );
        return {
          ...clip,
          start_time: Number((snapped.startMs / 1000).toFixed(2)),
          end_time: Number((snapped.endMs / 1000).toFixed(2))
        };
      });
    }
    
    // Apply constrained natural-language moment query re-ranking if momentPrompt was requested
    const momentPrompt = typeof (data as any)?.momentPrompt === 'string'
      ? (data as any).momentPrompt.trim()
      : '';
    if (momentPrompt.length > 0 && clips.length > 1) {
      const clipEvals = clips.map((clip) => {
        const scoreNorm = Number((clip as any).viral_score ?? (clip as any).score ?? 70) / 100;
        const text = [clip.title, clip.summary, (clip as any).transcript].filter(Boolean).join(' ');
        return {
          correlationId: createCorrelationId('moment-query'),
          candidateId: clip.id,
          timestamp: new Date().toISOString(),
          candidate: {
            candidateId: clip.id,
            startMs: Math.round((clip.start_time || 0) * 1000),
            endMs: Math.round((clip.end_time || 30) * 1000),
            durationMs: Math.max(1000, Math.round(((clip.end_time || 30) - (clip.start_time || 0)) * 1000)),
            hook: scoreNorm,
            storyCompleteness: 0.8,
            emotion: 0.7,
            visualInterest: 0.7,
            topic: 0.8,
            speakerContext: 0.8,
            confidence: 0.9,
            evidence: [],
            boundaryHints: { start: '', end: '' },
            whySelected: [clip.title || '', clip.summary || ''].filter(Boolean),
            text,
          },
          debateTrail: { evaluations: [], compositeScore: scoreNorm },
          judgeDecision: { finalScore: scoreNorm, confidence: 0.9, accept: true, fallbackUsed: false },
        };
      });
      const rankedByIntent = MomentQueryMatcher.filterAndRank(clipEvals, momentPrompt);
      const clipById = new Map(clips.map((c) => [c.id, c]));
      const reordered = rankedByIntent
        .map((item) => clipById.get(item.evaluation.candidateId))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));
      if (reordered.length > 0) {
        clips = reordered;
      }
    }

    // Ensure every clip ID is a valid UUID so Supabase inserts for nexus_signals do not throw syntax errors
    clips = clips.map(clip => {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clip.id);
      return {
        ...clip,
        id: isUuid ? clip.id : crypto.randomUUID()
      };
    });
    
    console.log(`[SYNC] Llama-3.3 / AI Detection DONE -> Successfully decoded ${clips.length} viral segments.`);
    recordStage(
      monitor,
      'stage_3_segment_generation',
      stage3StartedAt,
      clips.length > 0 ? 'success' : 'skipped',
      {
        fallback_used: generationMode !== 'ai',
        error: recoveryReason,
      }
    );
    debugData.stages.stage_3 = {
      clip_count: clips.length,
      generation_mode: generationMode,
      execution_time_ms: monitor.stages.stage_3_segment_generation.durationMs,
      fallback_used: generationMode !== 'ai',
    };
    
    // â”€â”€ Step 2.5: Neural Nexus Modular Analysis â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const stageNexusStartedAt = Date.now();
    const clipAnalyses = new Map<string, any>();
    console.log(`[Nexus]: Initiating Modular Analysis for ${clips.length} segments in parallel...`);

    // Fix 4: Limit parallel FFmpeg + Nexus calls — pLimit already imported at top of file
    const nexusLimit = pLimit(2);
    const nexusAnalysisPromises = clips.map((clip, idx) => nexusLimit(async () => {
      try {
        const clipDuration = clip.end_time - clip.start_time;

        // â”€â”€ Extract analysis frames for Stage 5b Cinematic Cropping â”€â”€
        let analysisDir: string | undefined;
        if (NEXUS_FEATURES.cinematic_cropping && clipDuration > 0) {
          analysisDir = path.join(tempDir, `frames_${clip.id}`);
          fs.mkdirSync(analysisDir, { recursive: true });
          // Fix 2: Preserve path for cleanup even when extraction fails (analysisDir gets cleared below)
          const analysisDirForCleanup = analysisDir;
          try {
            await processor.extractAnalysisFrames(inputPath, clip.start_time, clipDuration, analysisDir);
          } catch (frameErr: any) {
            console.warn(`[Worker]: Frame extraction failed for clip ${idx + 1} (non-fatal): ${frameErr.message}`);
            analysisDir = undefined; // Fall through to center crop
          }
          // Fix 2: Always clean up the directory whether extraction succeeded or failed
          if (analysisDirForCleanup) {
            // Defer cleanup until after analysis completes — see cleanup block below
            (clip as any)._analysisDirForCleanup = analysisDirForCleanup;
          }
        }

        const clipSegments = segments.filter(s => s.start >= clip.start_time && s.end <= clip.end_time);
        const analysis = await nexus.analyzeClip(
          inputPath, transcriptionText, clipSegments,
          { runId: jobId, clipId: clip.id, isDraftMode, startTime: clip.start_time, endTime: clip.end_time },
          analysisDir,
          clipDuration,
          clip.start_time
        );

        // Fix 2: Cleanup frames after analysis — use preserved path so failed extractions also clean up
        const cleanupDir = (clip as any)._analysisDirForCleanup || analysisDir;
        if (cleanupDir) {
          try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch {}
          delete (clip as any)._analysisDirForCleanup;
        }

        (clip as any).enhancements = analysis.enhancements;
        (clip as any).nexus_metadata = analysis.metadata;
        clipAnalyses.set(clip.id, analysis);

        if (NEXUS_FEATURES.scoring_merge_enabled) {
          const oldScore = clip.virality_score;
          // Fix 1: Guard against NaN — finalScoreOffset may be NaN when a sub-signal crashes.
          // Log the invalid signal so it is distinguishable from a genuine neutral offset.
          const rawOffset = analysis.finalScoreOffset;
          let offset: number;
          if (Number.isFinite(rawOffset)) {
            offset = rawOffset * 100;
          } else {
            console.warn(`[Nexus]: Clip ${idx + 1} — non-finite finalScoreOffset (${rawOffset}). Treating as 0. scoreStatus=invalid_signal scoreReason=non_finite_finalScoreOffset`);
            offset = 0;
          }
          clip.virality_score = Math.min(99, Math.max(80, Math.round(oldScore + offset)));
          console.log(`[Nexus]: Clip ${idx + 1} Score Adjusted: ${oldScore} -> ${clip.virality_score} (Offset: ${offset.toFixed(1)})`);
        }

        learning.logResult(jobId, clip.id, clip.virality_score, analysis);

        const perClipSummary = analysis.metadata?.pipeline_summary || {};
        for (const stageKey of perClipSummary.run || []) {
          monitor.run.add(stageKey);
        }
        for (const stageKey of perClipSummary.skipped || []) {
          monitor.skipped.add(stageKey);
        }
        for (const stageKey of perClipSummary.failed || []) {
          monitor.failed.add(stageKey);
        }

        const stageTimes = analysis.metadata?.durationMs || {};
        for (const [stageKey, executionTime] of Object.entries(stageTimes)) {
          const status = (perClipSummary.failed || []).includes(stageKey)
            ? 'failed'
            : (perClipSummary.skipped || []).includes(stageKey)
              ? 'skipped'
              : 'success';
          const existing = monitor.stages[stageKey];
          if (!existing || Number(executionTime) > existing.durationMs) {
            monitor.stages[stageKey] = {
              durationMs: Number(executionTime) || 0,
              startedAt: new Date(Date.now() - (Number(executionTime) || 0)).toISOString(),
              finishedAt: new Date().toISOString(),
              status,
            };
          }
        }
      } catch (nexusError) {
        console.error(`[Nexus]: Analysis failed for clip ${idx + 1}, skipping.`, nexusError);
      }
    }));

    await Promise.all(nexusAnalysisPromises);
    recordStage(
      monitor,
      'stage_2_to_12_nexus_modules',
      stageNexusStartedAt,
      clipAnalyses.size > 0 ? 'success' : 'skipped',
      {
        fallback_used: clipAnalyses.size !== clips.length,
      }
    );
    
    if (clips.length === 0) {
      console.warn(`[Worker]: AI Detection returned 0 clips (sparse speech or threshold clamp). Generating fallback timeline clips...`);
      recoveryMode = true;
      generationMode = 'recovery';
      clips = buildRecoveryClips(sourceDuration, numClips);
    }

    // â”€â”€ Intelligence Orchestrator: Python Engine Bridge â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    orchestrationContext = null;
    if (isOrchestratorEnabled() && !isDraftMode) {
      const orchStartedAt = Date.now();
      console.log(`[Intelligence Orchestrator]: Launching Python intelligence pipeline...`);
      try {
        const orchestrator = IntelligenceOrchestrator.getInstance();
        const orchPayload: Record<string, any> = {
          job_id: jobId,
          video_path: inputPath,
          video_type: pipelineContext.category.category,
          platform: 'tiktok',
          duration: sourceDuration,
          transcript: transcriptionText,
          segments: segments.map((s: any) => ({
            start: s.start,
            end: s.end,
            text: s.text,
          })),
          words: words.map((w: any) => ({
            word: w.word,
            start: w.start,
            end: w.end,
          })),
          clips: clips.map((c: any) => ({
            id: c.id,
            start_time: c.start_time,
            end_time: c.end_time,
            title: c.title,
            virality_score: c.virality_score,
          })),
          events: pipelineContext.events || [],
          category: pipelineContext.category,
        };

        orchestrationContext = await orchestrator.run({
          jobId,
          videoPath: inputPath,
          videoType: pipelineContext.category.category,
          platform: 'tiktok',
          tempDir,
          payload: orchPayload,
          tiers: getActiveTiers(),
        });

        // Merge successful engine outputs into PipelineContext for downstream use
        if (ORCHESTRATOR_FEATURES.merge_results && orchestrationContext) {
          for (const [engineKey, result] of Object.entries(orchestrationContext.results)) {
            const res = result as any;
            if (res.status === 'success' && res.data) {
              (pipelineContext as any)[`orch_${engineKey}`] = res.data;
            }
          }
          console.log(`[Intelligence Orchestrator]: Merged ${Object.keys(orchestrationContext.results).length} engine outputs into pipeline context.`);
        }

        recordStage(monitor, 'stage_intelligence_orchestrator', orchStartedAt, 'success');
      } catch (orchError: any) {
        console.error(`[Intelligence Orchestrator]: Pipeline failed (non-fatal): ${orchError.message}`);
        recordStage(monitor, 'stage_intelligence_orchestrator', orchStartedAt, 'failed', {
          error: orchError.message,
        });
      }
    } else {
      console.log(`[Intelligence Orchestrator]: Skipped (EXCERPT_ORCHESTRATOR_ENABLED not set).`);
      monitor.skipped.add('stage_intelligence_orchestrator');
    }

    // Run Broadcast Graphics & Gameplay Density Engine (Phases 1-10)
    console.log(`[Graphics Engine]: Initiating Broadcast Graphics and Gameplay Density Engine...`);
    const visualFrames = (!isDraftMode && process.env.EXCERPT_NEXUS_BROADCAST_GRAPHICS === 'true') ? await broadcastGraphicsDetector.analyzeVideo(inputPath, pipelineContext) : [];
    
    // Map visual frames to context visual timeline
    pipelineContext.visualTimeline = visualFrames.map(vf => ({
      second: vf.second,
      segment_type: broadcastGraphicsDetector.classifySegment(vf, broadcastGraphicsDetector.calculateGraphicKeywordScore(vf.ocr_text), broadcastGraphicsDetector.calculateGameplayDensity(vf)),
      gameplay_density: broadcastGraphicsDetector.calculateGameplayDensity(vf),
      text_density: vf.text_density,
      motion_score: vf.motion_score
    }));

    // Output developer visual debugger timeline report
    if (!isDraftMode && process.env.EXCERPT_NEXUS_VISUAL_DEBUGGER === 'true') {
      visualDebugger.generateReport(visualFrames);
    }

    // Compute graphics intelligence metrics per clip candidate
    if (!pipelineContext.broadcastGraphics) {
      pipelineContext.broadcastGraphics = {};
    }

    for (const clip of clips) {
      const startSec = Math.floor(clip.start_time);
      const endSec = Math.ceil(clip.end_time);

      // Extract visual frames belonging to the clip's time range
      const clipFrames = visualFrames.filter(f => f.second >= startSec && f.second <= endSec);
      
      let avgTextDensity = 0;
      let avgMotion = 0;
      let avgPlayerCount = 0;
      let avgPlayerDensity = 0;
      let avgFieldConfidence = 0;
      let fieldVisibleCount = 0;
      let ocrConcatenated = '';

      if (clipFrames.length > 0) {
        avgTextDensity = clipFrames.reduce((sum, f) => sum + f.text_density, 0) / clipFrames.length;
        avgMotion = clipFrames.reduce((sum, f) => sum + f.motion_score, 0) / clipFrames.length;
        avgPlayerCount = clipFrames.reduce((sum, f) => sum + f.player_count, 0) / clipFrames.length;
        avgPlayerDensity = clipFrames.reduce((sum, f) => sum + f.player_density, 0) / clipFrames.length;
        avgFieldConfidence = clipFrames.reduce((sum, f) => sum + f.field_confidence, 0) / clipFrames.length;
        fieldVisibleCount = clipFrames.filter(f => f.field_visible).length;
        ocrConcatenated = clipFrames.map(f => f.ocr_text).filter(Boolean).join(' ');
      }

      const compositeFrame: any = {
        second: startSec,
        detected: clipFrames.length > 0 ? clipFrames.some(f => f.detected) : false,
        confidence: clipFrames.length > 0 ? Math.max(...clipFrames.map(f => f.confidence)) : 0.0,
        graphic_type: clipFrames.find(f => f.graphic_type !== 'none')?.graphic_type ?? 'none',
        text_density: isNaN(avgTextDensity) ? 0 : avgTextDensity,
        motion_score: isNaN(avgMotion) ? 0 : avgMotion,
        field_visible: fieldVisibleCount > (clipFrames.length / 2),
        field_confidence: isNaN(avgFieldConfidence) ? 0 : avgFieldConfidence,
        player_count: isNaN(avgPlayerCount) ? 0 : Math.round(avgPlayerCount),
        player_density: isNaN(avgPlayerDensity) ? 0 : avgPlayerDensity,
        ocr_text: ocrConcatenated
      };

      const ocrScore = broadcastGraphicsDetector.calculateGraphicKeywordScore(ocrConcatenated);
      const gameplayDensity = broadcastGraphicsDetector.calculateGameplayDensity(compositeFrame);
      let penalty = broadcastGraphicsDetector.calculateGraphicPenalty(compositeFrame, ocrScore);
      const visualSegment = broadcastGraphicsDetector.classifySegment(compositeFrame, ocrScore, gameplayDensity);

      // Event-Aware Graphics Preservation (Phase 9)
      const hasEventNearby = (pipelineContext.wowMoments || []).some(
        (w) => Math.abs(w.timestamp - clip.start_time) < 15.0 || Math.abs(w.timestamp - clip.end_time) < 15.0
      );

      let eventImportance = 0;
      if (hasEventNearby && penalty < 0) {
        penalty = 0; // Remove penalty
        eventImportance = 10; // Apply bonus
      }

      // Replay importance (Phase 10)
      const hasReplay = (pipelineContext.replaySegments || []).some(
        (r) => r.start >= clip.start_time && r.end <= clip.end_time
      );
      const replayImportance = hasReplay ? 25 : 0;

      pipelineContext.broadcastGraphics[clip.id] = {
        detected: compositeFrame.detected,
        confidence: compositeFrame.confidence,
        graphic_type: compositeFrame.graphic_type,
        gameplay_density: gameplayDensity,
        graphic_penalty: penalty,
        visual_segment: visualSegment
      };

      (clip as any).gameplay_density = gameplayDensity;
      (clip as any).graphic_penalty = penalty;
      (clip as any).replay_importance = replayImportance;
      (clip as any).event_importance = eventImportance;

      // Apply Clip Boundary Protection (Phase 12)
      const adjustedBoundary = protectClipBoundaries(clip.start_time, clip.end_time, pipelineContext);
      clip.start_time = adjustedBoundary.start;
      clip.end_time = adjustedBoundary.end;
    }

    // Run V3 Engines for all candidate clips before ranking
    if (EXPERIMENTAL_FEATURES.v3_engines) {
      console.log(`[V3 Engines]: Evaluating narrative, curiosity, payoff, emotion, retention, completeness, and viral patterns...`);
      universalWowMomentEngineV2.generate(pipelineContext);
      for (const clip of clips) {
        if (EXPERIMENTAL_FEATURES.narrative_engine) narrativeIntelligenceEngine.analyze(clip.id, clip.start_time, clip.end_time, pipelineContext);
        curiosityGapEngine.analyze(clip.id, clip.start_time, clip.end_time, pipelineContext);
        payoffDetectionEngine.analyze(clip.id, clip.start_time, clip.end_time, pipelineContext);
        emotionIntelligenceEngine.analyze(clip.id, clip.start_time, clip.end_time, pipelineContext);
        retentionPredictionEngine.predict(clip.id, clip.start_time, clip.end_time, pipelineContext);
        viralPatternEngine.classify(clip.id, clip.start_time, clip.end_time, pipelineContext);
        clipCompletenessEngine.analyze(clip.id, clip.start_time, clip.end_time, pipelineContext);
        viewerSatisfactionEngine.calculate(clip.id, pipelineContext);
      }
    }

    // Calculate timeline coverage percentage
    let timelineCoveragePercent = 0;
    if (sourceDuration > 0 && excludedZones.length > 0) {
      // Simple approximation of unique coverage seconds
      // Let's merge intervals to get the exact coverage seconds
      const sortedZones = [...excludedZones].sort((a, b) => a.start - b.start);
      let totalCoverageSeconds = 0;
      let currentStart = -1;
      let currentEnd = -1;

      for (const zone of sortedZones) {
        if (currentStart === -1) {
          currentStart = zone.start;
          currentEnd = zone.end;
        } else if (zone.start <= currentEnd) {
          currentEnd = Math.max(currentEnd, zone.end);
        } else {
          totalCoverageSeconds += (currentEnd - currentStart);
          currentStart = zone.start;
          currentEnd = zone.end;
        }
      }
      if (currentStart !== -1) {
        totalCoverageSeconds += (currentEnd - currentStart);
      }
      timelineCoveragePercent = (totalCoverageSeconds / sourceDuration) * 100;
      console.log(`[Worker]: Calculated video timeline coverage is ${timelineCoveragePercent.toFixed(1)}%`);
    }

    stage6StartedAt = Date.now();
    rankingDecision = rankClipCandidates(
      clips.map((clip, index) => {
        const analysis = clipAnalyses.get(clip.id);
        const satisfaction = pipelineContext.satisfaction?.[clip.id]?.satisfaction_score ?? 50;
        const retention = pipelineContext.retention?.[clip.id]?.retention_score ?? 50;
        const emotionArc = pipelineContext.emotionIntelligence?.[clip.id]?.arc_strength ?? 50;
        const narrativeScore = pipelineContext.narrative?.[clip.id]?.narrative_score ?? 50;
        const curiosity = pipelineContext.curiosity?.[clip.id]?.curiosity_score ?? 50;
        const payoff = pipelineContext.payoff?.[clip.id]?.payoff_strength ?? 50;

        return {
          id: clip.id,
          originalIndex: index,
          originalScore: Number((((clip.clip_score || clip.virality_score || 0) / 100)).toFixed(4)),
          audioScore: Number((analysis?.signals?.audio?.score || 0.5).toFixed(4)),
          faceScore: Number(((analysis?.signals?.face?.score ?? ((clip.face_focus_score || 50) / 100))).toFixed(4)),
          visualScore: Number((analysis?.signals?.visual?.score || 0.5).toFixed(4)),
          hookScore: Number((analysis?.signals?.hook?.score || 0.5).toFixed(4)),
          satisfactionScore: satisfaction / 100,
          retentionScore: retention / 100,
          emotionArcScore: emotionArc / 100,
          narrativeScore: narrativeScore / 100,
          curiosityScore: curiosity / 100,
          payoffScore: payoff / 100,
          gameplayDensity: ((clip as any).gameplay_density ?? 50) / 100,
          graphicPenalty: (clip as any).graphic_penalty ?? 0,
          replayImportance: (clip as any).replay_importance ?? 0,
          eventImportance: (clip as any).event_importance ?? 0,
          heatmapScore: heatmap.length > 0 ? extractCandidateHeatmapScore(heatmap, clip.start_time, clip.end_time) : undefined,
        };
      }),
      clips[0]?.id,
      pipelineContext.category.category,
      timelineCoveragePercent
    );

    // Store V3 telemetry for feedback loop learning
    if (EXPERIMENTAL_FEATURES.boundary_learning) {
      for (const clip of clips) {
        try {
          await learningSubsystem.logTelemetry(
            jobId,
            clip.id,
            rankingDecision.scores[clip.id] || clip.virality_score,
            rankingDecision.reasonForSelection,
            pipelineContext
          );
        } catch (logErr) {
          console.warn(`[V3 Learning]: Skipped telemetry log for ${clip.id}:`, logErr);
        }
      }
    }

    // Apply Diversity Ranking & Overlap Exclusions (Two-Stage Checker)
    let finalSelectedClips: PlannedClip[] = [];
    const orderedClips = rankingDecision.orderedIds
      .map((clipId: string) => clips.find((clip: any) => clip.id === clipId))
      .filter((clip: any): clip is PlannedClip => Boolean(clip));

    // Determine overlap threshold based on avoidSimilarClips parameter
    const overlapThreshold = avoidSimilarClips === 'strict' ? 0.05 : avoidSimilarClips === 'balanced' ? 0.30 : 0.85;

    // Load VideoMemoryService
    const { VideoMemoryService } = require('../services/video_memory_service');
    const memoryService = VideoMemoryService.getInstance();

    for (const candidate of orderedClips) {
      if (finalSelectedClips.length >= numClips) break;

      // 1. Check overlap against currently selected clips in this run
      const localOverlap = finalSelectedClips.some(existing => {
        const overlap = Math.max(0, Math.min(existing.end_time, candidate.end_time) - Math.max(existing.start_time, candidate.start_time));
        const shorter = Math.max(1, Math.min(existing.end_time - existing.start_time, candidate.end_time - candidate.start_time));
        return (overlap / shorter) > overlapThreshold;
      });

      if (localOverlap) {
        console.log(`[Diversity Engine]: Skipping candidate ${candidate.id} (${candidate.start_time}s - ${candidate.end_time}s) due to local overlap conflict.`);
        continue;
      }

      // Stage 1 Check: Fast Time-Overlap Exclusion Zones check in Database
      let isOverlapDuplicate = false;
      try {
        isOverlapDuplicate = await memoryService.checkOverlap(videoUrl, candidate.start_time, candidate.end_time);
      } catch (err: any) {
        console.warn('[Diversity Engine] Stage 1 database overlap check failed, falling back to local memory logic:', err.message);
        // Fallback to local memory overlap logic if DB fails
        isOverlapDuplicate = existingClipsMemories.some(existing => {
          const overlap = Math.max(0, Math.min(existing.end_time, candidate.end_time) - Math.max(existing.start_time, candidate.start_time));
          const shorter = Math.max(1, Math.min(existing.end_time - existing.start_time, candidate.end_time - candidate.start_time));
          return (overlap / shorter) > overlapThreshold;
        });
      }

      if (isOverlapDuplicate) {
        console.log(`[Diversity Engine]: Skipping candidate ${candidate.id} (${candidate.start_time}s - ${candidate.end_time}s) due to time overlap exclusion zone with existing clips.`);
        continue;
      }

      // Stage 2 Check: Semantic Similarity Check (Slow Path)
      // Only execute slow path if Stage 1 (Time Overlap) check passes.
      // Compute temporary candidate embedding using AI service
      let isSemanticDuplicate = false;
      try {
        const textToEmbed = candidate.content || candidate.title;
        if (textToEmbed) {
          const embeddingResponse = await aiService.generateEmbedding(textToEmbed);
          if (embeddingResponse && embeddingResponse.embedding) {
            (candidate as any).temp_embedding = embeddingResponse.embedding;
            isSemanticDuplicate = await memoryService.checkSemanticSimilarity(videoUrl, embeddingResponse.embedding, 0.80);
          }
        }
      } catch (err: any) {
        console.warn('[Diversity Engine] Stage 2 semantic similarity check skipped due to error:', err.message);
      }

      if (isSemanticDuplicate) {
        console.log(`[Diversity Engine]: Skipping candidate ${candidate.id} (${candidate.start_time}s - ${candidate.end_time}s) due to semantic similarity overlap threshold (80%).`);
        continue;
      }

      finalSelectedClips.push(candidate);
    }

    // Fallback in case diversity filter pruned too aggressively
    if (finalSelectedClips.length === 0 && orderedClips.length > 0) {
      console.warn('[Diversity Engine]: Strict filters returned zero clips. Falling back to simple ordering.');
      finalSelectedClips = orderedClips.slice(0, numClips);
    }

    clips = finalSelectedClips;

    }


    recordStage(monitor, 'stage_6_ranking', stage6StartedAt, 'success');
    debugData.stage_6 = {
      top_segment_id: rankingDecision.topSegmentId,
      top_segment_score: rankingDecision.topSegmentScore,
      score_breakdown: rankingDecision.scoreBreakdown,
      weights_used: rankingDecision.weightsUsed,
      reason_for_selection: rankingDecision.reasonForSelection,
    };
    
    console.log(`[SYNC] FFmpeg / Clipping START -> Cutting ${clips.length} segments...`);
    
    // ─── Step 3: Enqueue Render Jobs ──────────────────────────
    const stage11StartedAt = Date.now();
    try { await JobStateMachine.transition(db, jobId, JobStatus.DETECTING_CLIPS, { progress: 60 }); } catch {}
    console.log(`[Worker]: Enqueueing ${clips.length} clips for renderWorker...`);
    
    const dbClips = [];
    const validationWarnings: string[] = [];

    for (let clipIndex = 0; clipIndex < clips.length; clipIndex++) {
      const clip = clips[clipIndex];
      const clipId = clip.id;
      let renderStart = clip.start_time;
      let renderEnd = clip.end_time;
      let duration = renderEnd - renderStart;
      
      const shortSourceFloor = Math.max(1, Number(sourceDuration.toFixed(2)));
      const shortSourceSlack = sourceDuration < 30 ? Math.min(0.75, Math.max(0.25, sourceDuration * 0.08)) : 0;
      const minDuration = sourceDuration < 30 ? Math.max(2, Number((shortSourceFloor - shortSourceSlack).toFixed(2))) : clip.isRecovery ? 10.0 : 15.0;

      if (sourceDuration < 30 && duration >= Math.max(2, Number((sourceDuration * 0.72).toFixed(2))) && duration < shortSourceFloor) {
        renderStart = 0;
        renderEnd = shortSourceFloor;
        duration = renderEnd - renderStart;
      }
      
      // Intelligent boundary clamp: If candidate was snapped slightly below minDuration,
      // expand boundaries symmetrically within [0, sourceDuration] to preserve the clip rather than discarding.
      if (duration < minDuration && sourceDuration >= minDuration) {
        const deficit = minDuration - duration;
        const expandBack = Math.min(renderStart, deficit / 2);
        const expandForward = Math.min(sourceDuration - renderEnd, deficit - expandBack);
        const remainingDeficit = deficit - (expandBack + expandForward);
        const finalBack = Math.min(renderStart, expandBack + remainingDeficit);

        renderStart = Math.max(0, Number((renderStart - finalBack).toFixed(3)));
        renderEnd = Math.min(sourceDuration, Number((renderEnd + expandForward).toFixed(3)));
        duration = renderEnd - renderStart;

        console.log(`[Worker]: Clamped sub-${minDuration}s clip ${clipIndex + 1} from ${clip.start_time.toFixed(1)}s-${clip.end_time.toFixed(1)}s to ${renderStart}s-${renderEnd}s (${duration.toFixed(1)}s).`);
      }

      if (duration < minDuration) {
        console.warn(`[Worker]: Clip ${clipIndex + 1} (${duration.toFixed(1)}s) cannot reach ${minDuration}s within source bounds (${sourceDuration}s). Discarding.`);
        continue;
      }

      let cropPlan = (clip as any).nexus_metadata?.crop_plan || {};
      
      if (pipelineContext.category.category === 'football' && !isDraftMode) {
        if (EXPERIMENTAL_FEATURES.football_intelligence) {
          try {
            const orchestrator = IntelligenceOrchestrator.getInstance();
            const payload = { videoPath: inputPath, clipId, start_time: renderStart, end_time: renderEnd, cropPlan };
            const criticRes = await orchestrator.runSingle('ball_visibility_critic', payload, tempDir);
            const repairRes = await orchestrator.runSingle('ball_visibility_repair', { ...payload, critic: criticRes }, tempDir, { ball_visibility_critic: criticRes });
            const reframeRes = await orchestrator.runSingle('reframe_engine', { ...payload, repair: repairRes }, tempDir, { ball_visibility_repair: repairRes });
            const predictiveRes = await orchestrator.runSingle('predictive_crop_engine', { ...payload, reframe: reframeRes }, tempDir, { reframe_engine: reframeRes });

            if (predictiveRes.data?.crop_plan) {
               cropPlan = predictiveRes.data.crop_plan;
            }
          } catch (err: any) {
            console.warn(`[Worker]: Football Crop Ownership sequence failed for clip ${clipIndex + 1}.`, err.message);
          }
        }
      }

      const clipTitle = (clip as any).enhancements?.title || clip.title || `Viral Fragment #${clipId.slice(0, 4)}`;
      const hookText = (clip as any).enhancements?.hook || clip.hook || clip.content;
      const summaryText = (clip as any).enhancements?.description || clip.summary || clip.content;
      const clipScore = clip.clip_score || clip.virality_score;

      // Extract words matching this clip's time range
      // Fix 3: Use strict intersection (word.end > start AND word.start < end) — consistent with
      // renderWorker's canonical word intersection. The old ±0.25 slack re-introduced the
      // clamping-to-zero bug that Phase 3 fixed.
      const rawClipWords = (clip as any).words || (words || []).filter(
        (w: any) => typeof w.start === 'number' && typeof w.end === 'number' && w.end > renderStart && w.start < renderEnd
      );
      (clip as any).words = rawClipWords;

      // Compute canonical L5 render cache hash (shared with renderWorker)
      const is169_1 = (data as any).aspectRatio === '16:9' || (data as any).aspectRatio === '1920-1080';
      const effectiveFraming1 = (data as any).framingMode || (is169_1 ? 'widescreen' : 'smart_crop');
      const rawHook1 = hookText || (clip as any)?.title || '';
      const finalHook1 = (effectiveFraming1 === 'fit_headline')
        ? aiService.formatViralMemeHeadline(rawHook1)
        : rawHook1;
      const effectiveCropPlanForCache = (is169_1 || (data as any)?.framingMode === 'fit_headline' || (data as any)?.framingMode === 'fit_letterbox') ? null : cropPlan;
      const effectiveCaptionStyle1 = (data as any)?.captionPolicy?.style || (data as any)?.caption_style || (data as any)?.captionPreset || (data as any)?.caption_preset || 'submagic';
      const candidateHash = computeRenderCacheKey({
        urlToHash: videoUrl || data.videoUrl,
        clipStart: renderStart,
        clipEnd: renderEnd,
        cropPlan: effectiveCropPlanForCache,
        aspectRatio: (data as any).aspectRatio || '9:16',
        framingMode: effectiveFraming1,
        captionStyle: effectiveCaptionStyle1,
        captionWords: rawClipWords,
        generationMode: userRequestedMode,
        hookText: finalHook1,
      });
      const generationKey = candidateHash;

      // Plan micro jump-cuts to eliminate dead-air pauses (>0.55s)
      let jumpCutPlan: any = null;
      if (rawClipWords && rawClipWords.length > 0) {
        try {
          const plan = jumpCutter.planJumpCuts(rawClipWords, renderStart, renderEnd);
          jumpCutPlan = {
            time_saved_sec: plan.timeSavedSec,
            total_new_duration_sec: plan.totalNewDurationSec,
            total_original_duration_sec: plan.totalOriginalDurationSec,
            edl_segments: plan.edlSegments,
            retimed_words: plan.retimedWords,
          };
          if (plan.timeSavedSec > 0) {
            console.log(`[Worker]: MicroJumpCutter saved ${plan.timeSavedSec.toFixed(2)}s dead-air across ${plan.edlSegments.length} continuous speech segments for clip ${clipIndex + 1}.`);
          }
        } catch (jcErr: any) {
          console.warn(`[Worker]: MicroJumpCutter skipped for clip ${clipIndex + 1}: ${jcErr.message}`);
        }
      }
      (clip as any).jump_cut_plan = jumpCutPlan;

      // ── Phase F: Lightweight Performance Prediction Score ──────────────────
      // Draws ONLY from signals already computed by V3 engines above.
      // No new model, no new service, no new network call.
      //
      // FIX-Con5: When ENABLE_V3_ENGINES is off, pipelineContext.retention /
      //   .curiosity / .emotionIntelligence / .viralPatterns are all undefined.
      //   The old fallbacks (?? 50 / ?? 30 / ?? 80) produced a uniform 56-65
      //   for every clip — worse than null because it implies differentiation.
      //   We now return null when V3 engines are off so the dashboard can
      //   render "N/A" rather than a misleading number.
      let performancePredictionScore: number | null = null;
      let performancePredictionBreakdown: Record<string, number | null> | null = null;

      if (EXPERIMENTAL_FEATURES.v3_engines) {
        const editorialComposite = (clip as any).editorial_plan?.composite_score ?? clipScore ?? 50;
        const retentionScore = pipelineContext.retention?.[clipId]?.retention_score ?? 50;
        const emotionArc = pipelineContext.emotionIntelligence?.[clipId]?.arc_strength ?? 50;
        const curiosityScore = pipelineContext.curiosity?.[clipId]?.curiosity_score ?? 50;
        const viralPatternPerf = pipelineContext.viralPatterns?.[clipId]?.historical_performance ?? 80;
        const viralPatternConf = pipelineContext.viralPatterns?.[clipId]?.confidence ?? 30;
        // Weighted composite — tunable, validated against Phase B benchmark.
        // Weights: editorial 35%, retention 25%, emotion arc 15%, curiosity 15%, viral pattern 10%.
        performancePredictionScore = Math.min(100, Math.max(0, Math.round(
          editorialComposite  * 0.35 +
          retentionScore      * 0.25 +
          emotionArc          * 0.15 +
          curiosityScore      * 0.15 +
          (viralPatternPerf * viralPatternConf / 100) * 0.10
        )));
        performancePredictionBreakdown = {
          editorial_composite: Number(editorialComposite.toFixed(1)),
          retention_score: retentionScore,
          emotion_arc: emotionArc,
          curiosity_score: curiosityScore,
          viral_pattern_weighted: Number((viralPatternPerf * viralPatternConf / 100).toFixed(1)),
          final_score: performancePredictionScore,
        };
      }

      // ── B-Roll Detection ────────────────────────────────────────────────────
      // Uses only signals already in perceptionSnapshot — zero extra cost.
      let detectedBRollSegments: import('../services/intelligence/BRollDetector').BRollSegment[] = [];
      if (perceptionSnapshot) {
        try {
          detectedBRollSegments = bRollDetector.detect(perceptionSnapshot, renderStart, renderEnd);
          if (!pipelineContext.bRollSegments) pipelineContext.bRollSegments = {};
          pipelineContext.bRollSegments[clipId] = detectedBRollSegments;
          if (detectedBRollSegments.length > 0) {
            console.log(`[Worker]: BRollDetector found ${detectedBRollSegments.length} B-roll segment(s) in clip ${clipIndex + 1}.`);
          }
        } catch (brErr: any) {
          console.warn(`[Worker]: BRollDetector skipped for clip ${clipIndex + 1}: ${brErr.message}`);
        }
      }

      // DB.1: Prepare Clip DB record
      const dbClip = {
        id: clipId,
        job_id: jobId,
        status: 'pending',
        environment: (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development')),
        title: clipTitle,
        start_time: renderStart,
        end_time: renderEnd,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        storage_path: '',
        thumbnail_url: '',
        metadata: {
          title: clipTitle,
          hook: hookText,
          summary: summaryText,
          generation_key: generationKey,
          selection_reason: clip.reason,
          virality_score: clip.virality_score,
          clip_score: clipScore,
          score_breakdown: clip.score_breakdown,
          generation_mode: userRequestedMode,
          candidate_strategy: generationMode,
          nexus: (clip as any).nexus_metadata,
          scale_type: (clip as any).scale_type,
          recommended_platform: (clip as any).recommended_platform,
          coherence_guard: (clip as any).coherence_guard,
          scene_cut_snapped: (clip as any).scene_cut_snapped,
          jump_cut_plan: jumpCutPlan,
          words: rawClipWords,
          // B-Roll detected segments (empty array = no B-roll detected)
          broll_segments: detectedBRollSegments,
          // Phase F: Performance Prediction
          performance_prediction: performancePredictionScore,
          performance_prediction_breakdown: performancePredictionBreakdown,
        }
      };
      (dbClip as any).words = rawClipWords;
      
      // Check cache immediately to prevent queuing duplicate render jobs
      const cachedRender = await db.getRenderCache(candidateHash);
      
      // Override ID if clip already exists in DB to allow UPSERT matching on primary key
      try {
        const { data: existingClip } = await db.getSupabase().from('clips').select('id').eq('metadata->>generation_key', candidateHash).maybeSingle();
        if (existingClip) {
          dbClip.id = existingClip.id;
        }
      } catch {}

      if (cachedRender) {
        console.log(`[Worker]: ⚡ L5 Cache HIT for clip ${clipId} during planning. Bypassing render queue.`);
        dbClip.status = 'uploaded';
        (dbClip as any).storage_path = cachedRender.storage_path;
        (dbClip as any).thumbnail_url = cachedRender.thumbnail_path;
        dbClips.push(dbClip);
        continue;
      }
      
      dbClips.push(dbClip);

      const renderJobData = {
        job_id: jobId,
        clip_id: dbClip.id,
        status: 'pending',
        environment: (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development')),
        payload: {
          videoUrl: videoUrl,
          clipStart: renderStart,
          clipEnd: renderEnd,
          clipWords: rawClipWords,
          // Fix 7: Declare coordinate system explicitly so renderWorker never has to guess
          wordsAreAbsolute: true,
          cropPlan: (is169_1 || (data as any)?.framingMode === 'fit_headline' || (data as any)?.framingMode === 'fit_letterbox') ? null : cropPlan,
          jumpCutPlan: jumpCutPlan,
          hookText: finalHook1,
          generationMode: userRequestedMode,
          generation_mode: userRequestedMode,
          aspectRatio: (data as any).aspectRatio || '9:16',
          framingMode: effectiveFraming1,
          caption_preset: (data as any).captionPreset || (data as any).caption_preset || 'tiktok',
          caption_style: (data as any).captionPreset || (data as any).caption_style || 'tiktok',
        }
      };
      
      // Store in a separate array instead of modifying dbClip
      (dbClips as any)._pendingRenderJobs = (dbClips as any)._pendingRenderJobs || [];
      if (dbClip.status !== 'uploaded') {
        (dbClips as any)._pendingRenderJobs.push(renderJobData);
      }
    }

    if (dbClips.length === 0) {
      throw new Error('No clips were generated to enqueue.');
    }

    // Save Idempotent Clips FIRST so foreign keys don't fail
    await Promise.race([
      db.saveClips(dbClips),
      new Promise((_, reject) => setTimeout(() => reject(new Error('PERSISTENCE_TIMEOUT')), 30000))
    ]);

    recordStage(monitor, 'stage_11_persistence', stage11StartedAt, 'success');

    const totalExecutionTimeMs = Date.now() - monitor.startedAt;

    const pipelineSummary = {
      modules_run: Array.from(monitor.run),
      modules_skipped: Array.from(monitor.skipped),
      modules_failed: Array.from(monitor.failed),
      total_execution_time_ms: totalExecutionTimeMs,
      validation_warnings: validationWarnings,
    };
    
    // Save to Analysis Cache
    try {
      await cacheService.setCache(videoHash, requiredVersions, {
        rawAnalysis: {
          transcript: transcriptionText,
          segments,
          words,
          category: pipelineContext.category,
        },
        candidateMoments: clips,
        renderPlans: dbClips.map(c => ({
          id: c.id,
          title: c.title,
          start_time: c.start_time,
          end_time: c.end_time,
          cropPlan: c.metadata?.nexus?.crop_plan,
        })),
        telemetry: {
          provider_used: aiService.lastTelemetry?.provider_used || 'unknown',
          provider_latency: aiService.lastTelemetry?.provider_latency || 0,
          cache_hit: isCacheHit,
          cache_version: requiredVersions.analysis_version,
        }
      });
    } catch (cacheSetErr: any) {
      console.warn('[Worker]: Non-fatal - failed to write to analysis cache:', cacheSetErr.message);
    }


    // ─── Step 3.5: Canonical Editorial State (ClipProject v1 & PublicationPlan) ─────
    const tempProjDir = path.join(process.cwd(), 'temp', jobId);
    if (!fs.existsSync(tempProjDir)) fs.mkdirSync(tempProjDir, { recursive: true });

    for (const clip of dbClips) {
      try {
        const rawClip = clips.find((c: any) => c.id === clip.id || c.metadata?.id === clip.id);
        const startTime = clip.start_time ?? rawClip?.start_time ?? 0;
        const endTime = clip.end_time ?? rawClip?.end_time ?? 0;
        const clipWords = (clip as any)?.words || (rawClip as any)?.words || (clip as any)?.metadata?.words || (words || []).filter(
          (w: any) => typeof w.start === 'number' && typeof w.end === 'number' && w.end > startTime && w.start < endTime
        );

        const cropData = (clip as any)?.metadata?.nexus?.crop_plan || (clip as any)?.cropPlan;
        const compositionPlan = cropData?.composition || createSingleSubjectComposition({
          x: cropData?.cropBox?.x ?? 0,
          y: cropData?.cropBox?.y ?? 0,
          width: cropData?.cropBox?.w ?? 1080,
          height: cropData?.cropBox?.h ?? 1920,
        });

        const clipProject = createClipProject({
          id: clip.id,
          jobId,
          sourceMediaId: sourceManifest?.storageKey || videoUrl,
          startTime,
          endTime,
          composition: compositionPlan,
          words: clipWords,
          titles: [clip.title, (clip as any)?.metadata?.hook || rawClip?.hook].filter(Boolean),
          description: (clip as any)?.metadata?.description || (clip as any)?.caption || rawClip?.content || '',
          hashtags: (clip as any)?.metadata?.hashtags || (rawClip as any)?.hashtags || [],
          hook: (clip as any)?.metadata?.hook || rawClip?.hook ? {
            headline: (clip as any)?.metadata?.hook || rawClip?.hook,
          } : undefined,
        });

        const pubPlan = createPublicationPlan({
          id: `pub_${clip.id}_yt`,
          projectId: clipProject.projectId,
          clipId: clip.id,
          targetPlatform: 'youtube_shorts',
          title: clip.title || 'Highlight Moment',
          description: (clip as any)?.metadata?.description || '',
          hashtags: (clip as any)?.metadata?.hashtags || ['#shorts'],
        });

        const localProjPath = path.join(tempProjDir, `${clip.id}-v1.json`);
        const localPubPath = path.join(tempProjDir, `${clip.id}-pub.json`);
        fs.writeFileSync(localProjPath, JSON.stringify(clipProject, null, 2), 'utf8');
        fs.writeFileSync(localPubPath, JSON.stringify(pubPlan, null, 2), 'utf8');

        const projectStorageKey = `jobs/${jobId}/projects/${clip.id}/v1.json`;
        const pubStorageKey = `jobs/${jobId}/publications/${clip.id}.json`;

        await Promise.all([
          storage.uploadFile(localProjPath, projectStorageKey).catch(() => null),
          storage.uploadFile(localPubPath, pubStorageKey).catch(() => null),
        ]);

        try { if (fs.existsSync(localProjPath)) fs.unlinkSync(localProjPath); } catch {}
        try { if (fs.existsSync(localPubPath)) fs.unlinkSync(localPubPath); } catch {}

        try {
          await db.getSupabase().from('clips').update({
            metadata: {
              ...((clip as any).metadata || {}),
              project_id: clipProject.projectId,
              project_version: 1,
              project_storage_key: projectStorageKey,
              publication_storage_key: pubStorageKey,
            }
          }).eq('id', clip.id);
        } catch {}
      } catch (projErr: any) {
        console.warn(`[Worker]: Non-fatal project initialization warning: ${projErr.message}`);
      }
    }

    // ─── Step 4: Render Subsystem & RenderPlan Contract ────────────────────
    const requestedCaptionStyle = (data as any)?.caption_style || (data as any)?.caption_preset || 'submagic';
    const requestedAspectRatio = (data as any)?.aspectRatio || '9:16';
    const renderPlan = createRenderPlan({
      jobId,
      requestedClips: data.numClips || data.num_clips || DEFAULT_PIPELINE_CONFIG.defaultClipCount,
      acceptedClips: dbClips,
      aspectRatio: requestedAspectRatio,
      captionPolicy: {
        required: true,
        style: requestedCaptionStyle,
        allowUncaptionedFallback: false,
      },
    });
    console.log(`[Worker]: RenderPlan created for job ${jobId} -> Scheduled ${renderPlan.renderJobs.length} render jobs for ${renderPlan.requestedClips} requested clips.`);

    // Enqueue each planned render job into the local/Firebase & DB queue
    for (const rj of renderPlan.renderJobs) {
      const clip = dbClips.find((c: any) => c.id === rj.clipId);
      const rawClip = clips.find((c: any) => c.id === rj.clipId || c.metadata?.id === rj.clipId);
      const is169_2 = requestedAspectRatio === '16:9' || requestedAspectRatio === '1920-1080' || (data as any)?.aspectRatio === '16:9' || (data as any)?.aspectRatio === '1920-1080';
      const effectiveFraming2 = (data as any)?.framingMode || (is169_2 ? 'widescreen' : 'smart_crop');
      const rawHook2 = (clip as any)?.metadata?.hook || (rawClip as any)?.hook || clip?.title || rawClip?.title || '';
      const finalHook2 = (effectiveFraming2 === 'fit_headline')
        ? aiService.formatViralMemeHeadline(rawHook2)
        : rawHook2;

      const renderPayload = {
        videoUrl: videoUrl,
        sourceStorageKey: sourceManifest?.storageKey,
        contentHash: sourceManifest?.contentHash,
        clipId: rj.clipId,
        clipStart: clip?.start_time ?? rawClip?.start_time ?? 0,
        clipEnd: clip?.end_time ?? rawClip?.end_time ?? 0,
        clipWords: (clip as any)?.words || (rawClip as any)?.words || (clip as any)?.metadata?.words || (words || []).filter(
          (w: any) => typeof w.start === 'number' && typeof w.end === 'number' && w.end > (clip?.start_time ?? 0) && w.start < (clip?.end_time ?? 60)
        ),
        wordsAreAbsolute: true,
        cropPlan: (is169_2 || (data as any)?.framingMode === 'fit_headline' || (data as any)?.framingMode === 'fit_letterbox') ? null : ((clip as any)?.metadata?.nexus?.crop_plan || (rawClip as any)?.metadata?.nexus?.crop_plan || (clip as any)?.cropPlan || null),
        jumpCutPlan: (clip as any)?.metadata?.jump_cut_plan || (rawClip as any)?.jump_cut_plan || null,
        composition: rj.composition || null,
        aspectRatio: rj.aspectRatio || requestedAspectRatio,
        framingMode: effectiveFraming2,
        quality: rj.quality,
        caption_style: (clip as any)?.metadata?.caption_style || requestedCaptionStyle,
        captionPolicy: renderPlan.captionPolicy,
        // Forward speaker tracking data to renderWorker when present
        faceData: (clip as any)?.metadata?.face_data || (clip as any)?.faceData || (rawClip as any)?.face_data || null,
        enableKinematicCrop: Boolean((clip as any)?.metadata?.face_data || (clip as any)?.faceData || (rawClip as any)?.face_data),
        // Phase E: Hook text for editorial hook card
        hookText: finalHook2,
      };

      const renderJobData = {
        id: rj.id,
        job_id: jobId,
        clip_id: rj.clipId,
        status: 'pending',
        environment: (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development')),
        payload: renderPayload,
      };

      try {
        await db.createRenderJob(renderJobData);
        console.log(`[Worker]: Render job ${rj.id} enqueued for clip ${rj.clipId}`);
      } catch (err: any) {
        console.warn(`[Worker]: Failed to queue render job ${rj.id}: ${err.message}`);
      }
    }

    // ─── P4.4 Event-Driven Render Fan-In ──────────────────────────────────────
    const expectedJobs = renderPlan.renderJobs.length;
    await db.updateJob(jobId, { expected_render_jobs: expectedJobs });

    // Save timeline coverage for memory service early before releasing worker slot
    try {
      for (const clip of dbClips) {
        try {
          const crypto = require('crypto');
          await memoryService.recordClipCoverage({
            video_id: videoUrl,
            start_time: clip.start_time,
            end_time: clip.end_time,
            clip_id: clip.id,
            transcript_hash: crypto.createHash('sha256').update((clip as any).caption || '').digest('hex'),
            story_signature: clip.metadata?.nexus?.story_signature || 'viral_moment',
            event_signature: clip.metadata?.nexus?.event_signature || 'moment',
            semantic_summary: (clip.metadata as any)?.description || (clip as any).caption,
            embedding: (clip as any).temp_embedding || null
          });
        } catch (memErr: any) {
          console.warn(`[Worker]: Primary timeline coverage write failed for clip ${clip.id}: ${memErr.message}`);
        }
      }
    } catch (memErr: any) {
      console.warn(`[Worker]: Timeline coverage write warning: ${memErr.message}`);
    }

    if (expectedJobs === 0) {
      console.log(`[Worker]: No render jobs scheduled for ${jobId}. Finalizing immediately...`);
      await JobFinalizerService.finalizeJob(db, jobId);
      return {
        status: 'completed',
        progress: 100,
        result: dbClips,
        generationMode,
        debug_data: debugData,
        pipeline_summary: pipelineSummary,
        totalExecutionTimeMs,
      };
    }

    // Transition parent job to WAITING_RENDER and release worker slot immediately
    const detectedBackends = dbClips
      .map((c: any) => c?.metadata?.nexus?.crop_plan?.detector_backend || c?.metadata?.nexus?.crop_plan?.detection_backend)
      .filter((b: any): b is string => typeof b === 'string' && b.length > 0);
    const primaryDetectorBackend = detectedBackends[0] || null;
    const anyCropFallback = dbClips.some((c: any) => Boolean(c?.metadata?.nexus?.crop_plan?.fallback_used));

    await JobStateMachine.transition(db, jobId, JobStatus.WAITING_RENDER, {
      progress: 85,
      expected_render_jobs: expectedJobs,
      stage_label: `Dispatched ${expectedJobs} render jobs. Awaiting event-driven fan-in.`,
      pipeline_summary: pipelineSummary,
      debug_data: debugData,
      performance_metrics: {
        total: totalExecutionTimeMs,
        download_ms: monitor.stages.stage_0_input?.durationMs ?? null,
        transcription_ms: monitor.stages.stage_1_transcript?.durationMs ?? null,
        ai_analysis_ms: monitor.stages.stage_3_segment_generation?.durationMs ?? null,
        ranking_ms: monitor.stages.stage_6_ranking?.durationMs ?? null,
        generation_mode: generationMode,
        cache_hit: isCacheHit,
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        durationMs: totalExecutionTimeMs,
        hwAccel: process.env.EXCERPT_HW_ACCEL || (process.env.NODE_ENV === 'production' ? 'cpu' : 'qsv'),
        fallbackUsed: Boolean(pipelineContext.category?.fallback_used || anyCropFallback || (!isCacheHit && generationMode !== 'ai')),
        detectorBackend: primaryDetectorBackend,
      }
    });

    console.log(`[Worker]: 🚀 Event-driven render fan-in active for ${jobId}. ${expectedJobs} jobs dispatched. Ingestion worker slot released.`);
    isWaitingRender = true;
    return {
      status: 'waiting_render',
      progress: 85,
      result: dbClips,
      generationMode,
      debug_data: debugData,
      pipeline_summary: pipelineSummary,
      totalExecutionTimeMs,
    };
  } catch (error: any) {
    const isCancel = error.message === 'Job was cancelled by the user.';
    const attempt = data.attempt || 1;
    const maxAttempts = data.maxAttempts || 3;
    const isFinalAttempt = attempt >= maxAttempts;
    const retryable = !isCancel && error.retryable !== false;
    const isTerminal = !retryable || isFinalAttempt || isCancel;
    
    const terminalStatus = isCancel ? JobStatus.CANCELLED : JobStatus.FAILED;
    console.error(`[Worker]: ❌ Job ${jobId} ${isCancel ? 'CANCELLED' : 'FAILED'} (Attempt ${attempt}/${maxAttempts}):`, error.message);
    const totalExecutionTimeMs = Date.now() - monitor.startedAt;
    const performanceMetrics = {
      total: totalExecutionTimeMs,
      // Stage timings — named consistently with success path and dashboard API expectations
      download_ms:        monitor.stages.stage_0_input?.durationMs           ?? null,
      transcription_ms:   monitor.stages.stage_1_transcript?.durationMs      ?? null,
      ai_analysis_ms:     monitor.stages.stage_3_segment_generation?.durationMs ?? null,
      ranking_ms:         monitor.stages.stage_6_ranking?.durationMs          ?? null,
      nexus_ms:           monitor.stages.stage_2_to_12_nexus_modules?.durationMs ?? null,
      classification_ms:  monitor.stages.stage_1_5?.durationMs                ?? null,
      // Download attempt telemetry — preserved on failure so strategy stats stay accurate
      download_attempts: (error as any).attempts
        ? (error as any).attempts
        : Array.isArray((debugData as any)?.download?.attempts)
          ? (debugData as any).download.attempts
          : [],
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      durationMs: totalExecutionTimeMs,
      hwAccel: process.env.EXCERPT_HW_ACCEL || (process.env.NODE_ENV === 'production' ? 'cpu' : 'qsv'),
      fallbackUsed: Boolean((debugData as any)?.category?.fallback_used),
      detectorBackend: (debugData as any)?.cropPlan?.detector_backend || (debugData as any)?.cropPlan?.detection_backend || null,
    };
    const pipelineSummary = {
      modules_run: Array.from(monitor.run),
      modules_skipped: Array.from(monitor.skipped),
      modules_failed: Array.from(new Set([...Array.from(monitor.failed), 'pipeline_failure'])),
      total_execution_time_ms: totalExecutionTimeMs,
      output_files: [],
    };

    const classifiedError = classifyPipelineError(error);
    const stderrTail = error.stderr ? error.stderr.split('\n').slice(-20).join('\n') : undefined;

    const errorDebugData = {
      ...debugData,
      stage: 'failed',
      operation: error.operation || 'unknown',
      exit_code: error.exitCode || 1,
      error_type: classifiedError.category,
      summary: classifiedError.summary,
      stderr_tail: stderrTail,
      timestamp: new Date().toISOString(),
      raw_message: error.message
    };

    try {
      if (isTerminal) {
        // IMPORTANT: If we are already in failed/cancelled state, do not override
        const { data: latestJob } = await db.getJob(jobId);
        if (latestJob?.status !== JobStatus.FAILED && latestJob?.status !== JobStatus.CANCELLED) {
          await JobStateMachine.transition(db, jobId, terminalStatus, {
            failed_reason: error.message,
            debug_data: errorDebugData,
            performance_metrics: performanceMetrics,
            pipeline_summary: pipelineSummary,
          });
        }
      } else {
        // Option B: Keep job in PROCESSING during internal retries, but persist telemetry
        await db.updateJob(jobId, {
          debug_data: errorDebugData,
          performance_metrics: performanceMetrics,
          pipeline_summary: pipelineSummary,
        });
      }
    } catch (dbError: any) {
      console.warn(`[Worker]: Failed to update job telemetry in DB: ${dbError.message}`);
    }

    if (isTerminal) {
      throw error;
    }

    return {
      status: isTerminal ? terminalStatus : JobStatus.PROCESSING,
      failedReason: error.message,
      retryable,
      totalExecutionTimeMs,
    };
  } finally {
    clearInterval(heartbeatInterval);
    // Only clean up tempDir if the job failed or finished locally; retain it for render workers when waiting_render
    if (tempDir && !isWaitingRender) {
      try { const fs = require('fs'); fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }

    if (uploadedSourcePathToCleanup) {
      try { const fs = require('fs'); fs.rmSync(uploadedSourcePathToCleanup, { force: true }); } catch {}
    }
  }
});

let isPolling = false;
let stopRequested = false;

async function processClaimedJobWithRetries(job: any, workerId: number) {
  let payload = job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload) ? { ...job.payload } : {};
  
  const configuredMaxAttempts = Number(payload.maxAttempts || JOB_MAX_ATTEMPTS);
  const maxAttempts = Number.isFinite(configuredMaxAttempts) ? Math.max(1, configuredMaxAttempts) : JOB_MAX_ATTEMPTS;
  
  // Load existing attempts from payload if present
  let attemptsHistory: any[] = Array.isArray(payload.attempts) ? payload.attempts : [];
  let attempt = attemptsHistory.length;

  if (attempt >= maxAttempts) {
    console.warn(`[Worker]: Job ${job.id} has already exhausted all ${maxAttempts} attempts. Marking as failed.`);
    try {
      await db.updateJob(job.id, {
        status: JobStatus.FAILED,
        failed_reason: payload.failedReason || 'Exhausted maximum retry attempts.'
      });
    } catch {}
    return { status: JobStatus.FAILED, failedReason: 'Exhausted maximum retry attempts.' };
  }

  let lastResult: any = null;

  while (attempt < maxAttempts && !stopRequested) {
    attempt += 1;
    const attemptStartedAt = new Date().toISOString();
    
    // Update the DB immediately to reflect the start of the retry
    const currentAttemptObj = {
      attempt,
      startedAt: attemptStartedAt,
      worker: workerId,
      success: false,
    };
    
    const attemptPayload = {
      ...payload,
      attempts: [...attemptsHistory, currentAttemptObj],
      maxAttempts
    };

    const jobData = {
      videoUrl: job.youtube_url || job.video_url || job.url,
      numClips: job.num_clips || 3,
      ...payload,
      attempt,
      maxAttempts,
    };

    try {
      // Because we use Option B, the status is ALWAYS 'processing' when retrying.
      // This is allowed by the strict state machine trigger.
      await JobStateMachine.transition(db, job.id, JobStatus.PROCESSING, {
        progress: attempt === 1 ? Math.max(0, Number(job.progress || 0)) : 0,
        payload: attemptPayload,
      });
    } catch (err: any) {
      console.warn(`[Worker]: Failed to persist retry attempt ${attempt}/${maxAttempts} start:`, err.message);
    }

    console.log(`[Worker]: Attempt ${attempt}/${maxAttempts} starting for job ${job.id}`);
    
    let attemptDurationMs = 0;
    
    if (job.job_type === 'voiceover' || job.payload?.job_type === 'voiceover') {
      console.warn(`[Worker]: Ignoring voiceover job ${job.id} as videoWorker no longer handles voiceovers.`);
      lastResult = { status: 'failed', failedReason: 'Voiceovers are handled by a dedicated worker.', retryable: false, totalExecutionTimeMs: 0 };
    } else {
      try {
        lastResult = await processVideoJob(job.id, jobData);
      } catch (err: any) {
        lastResult = { status: 'failed', failedReason: err.message || 'Unknown processing error', retryable: false, totalExecutionTimeMs: 0 };
      }
    }
    
    attemptDurationMs = lastResult?.totalExecutionTimeMs || 0;
    
    // Finalize attempt
    const completedAt = new Date().toISOString();
    const isSuccess = lastResult?.status === 'completed';
    const isWaitingRender = lastResult?.status === 'waiting_render';
    const retryable = lastResult?.retryable !== false;
    const failedReason = lastResult?.failedReason || (isSuccess || isWaitingRender ? undefined : 'Job failed before completion.');

    const finalizedAttemptObj = {
      ...currentAttemptObj,
      completedAt,
      success: isSuccess || isWaitingRender,
      retryable: isSuccess || isWaitingRender ? undefined : retryable,
      error: isSuccess || isWaitingRender ? undefined : failedReason,
      durationMs: attemptDurationMs
    };
    
    attemptsHistory.push(finalizedAttemptObj);
    payload = {
      ...payload,
      attempts: attemptsHistory,
      successfulAttempt: isSuccess || isWaitingRender ? attempt : undefined
    };

    if (isWaitingRender) {
      console.log(`[Worker]: Job ${job.id} transitioned to waiting_render. Ingestion successfully handed off to render fan-in.`);
      try {
        await db.updateJob(job.id, { payload });
      } catch(e) {}
      return lastResult;
    }

    if (isSuccess) {
      // The DB is already updated to completed by processVideoJob, but let's just make sure payload is synced
      try {
        await db.updateJob(job.id, { payload });
      } catch(e) {}
      return lastResult;
    }

    if (!retryable || attempt >= maxAttempts || stopRequested) {
      // Terminated. Ensure the DB is updated to failed.
      payload.exhausted_at = new Date().toISOString();
      try {
        await db.updateJob(job.id, { 
          payload,
          status: JobStatus.FAILED,
          failed_reason: failedReason || 'Job failed and retries exhausted'
        });
      } catch (err: any) {
        console.warn(`[Worker]: Failed to sync terminal payload for ${job.id}:`, err.message);
      }
      return { ...lastResult, status: JobStatus.FAILED, failedReason };
    }

    const retryDelayMs = getRetryDelayMs(attempt);
    console.log(`[Worker]: Job ${job.id} failed attempt ${attempt}/${maxAttempts} - ${failedReason}. Retrying in ${retryDelayMs/1000}s...`);
    
    payload.next_retry_at = new Date(Date.now() + retryDelayMs).toISOString();
    
    // As requested: At the end of every retry cycle persist immediately!
    try {
      await db.updateJob(job.id, { payload });
    } catch(e: any) {
      console.warn(`[Worker]: Failed to persist retry payload for ${job.id}:`, e.message);
    }

    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    await sleep(retryDelayMs);
  }

  return lastResult;
}

let activeWorkers = 0;
const MAX_CONCURRENT_WORKERS = 5;
const inFlightJobIds = new Set<string>();

const pollForJobs = async (workerId: number) => {
  console.log(`[Worker-${workerId}]: 🟢 Polling started.`);
  while (!stopRequested) {
    try {
      const workerEnv = (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development'));
      const job = await db.getNextQueuedJob(workerEnv);
      
      if (job) {
        if (inFlightJobIds.has(job.id)) {
          // Already in progress by another worker thread
          await new Promise(resolve => setTimeout(resolve, 1500));
          continue;
        }

        inFlightJobIds.add(job.id);
        try {
          console.log(`[Worker-${workerId}]: ⚡ Processing Job ${job.id}`);
          const result = await processClaimedJobWithRetries(job, workerId);
          if (result?.status === 'completed') {
            console.log(`[Worker-${workerId}]: ✅ Job ${job.id} finished.`);
          } else {
            console.warn(`[Worker-${workerId}]: Job ${job.id} ended with status ${result?.status || 'unknown'}.`);
          }
        } finally {
          inFlightJobIds.delete(job.id);
        }
      } else {
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    } catch (err: any) {
      console.error(`[Worker-${workerId}]: ❌ Error:`, err.message);
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
  console.log(`[Worker-${workerId}]: 🛑 Stopped.`);
};

export const startWorker = async () => {
  if (isPolling) {
    console.log('[Worker]: Neural Worker already running.');
    return;
  }

  isPolling = true;
  console.log(`[Worker]: 🚀 Gen-4 Cloud-Polling Worker Starting with Concurrency ${MAX_CONCURRENT_WORKERS}...`);

  // Pre-warm intelligence boundary policies to avoid cold-start race conditions
  try {
    await boundaryPolicyLoader.ensureInitialized();
  } catch (policyErr: any) {
    console.warn('[Worker]: Boundary policy pre-warming warning (fallback defaults active):', policyErr?.message || policyErr);
  }

  // Start the stale job reclamation sweeper periodically (every 5 minutes)
  const sweeperInterval = setInterval(async () => {
    try {
      console.log('[Worker Sweeper]: Checking for stalled/orphaned jobs...');
      const reclaimedIds = await db.reclaimOrphanedJobs();
      if (reclaimedIds.length > 0) {
        console.log(`[Worker Sweeper]: Reclaimed ${reclaimedIds.length} orphaned jobs:`, reclaimedIds);
      }
    } catch (err: any) {
      console.error('[Worker Sweeper]: Sweeper loop encountered error:', err.message);
    }

    try {
      // Daily clip cleanup (deletes clips older than 24 hours from Supabase DB and storage)
      await db.purgeOldClips(24);
    } catch (purgeErr: any) {
      console.warn('[Worker Sweeper]: Daily purge warning:', purgeErr.message);
    }
  }, 5 * 60000);

  // Trigger an initial purge check on worker start
  db.purgeOldClips(24).catch(() => {});

  // Start concurrent polling loops
  const workerPromises = Array.from({ length: MAX_CONCURRENT_WORKERS }, (_, i) => pollForJobs(i + 1));
  
  // Wait for all to stop if stopRequested
  await Promise.all(workerPromises);
  
  clearInterval(sweeperInterval);
  isPolling = false;
  console.log(`[Worker]: 🛑 All workers stopped.`);
};

export const stopWorker = () => {
  stopRequested = true;
};

/**
 * Extracted orchestration loop for testing purposes.
 */
export async function awaitRenderJobsAndFinalize(
  db: any,
  jobId: string,
  expectedClips: number,
  dbClips: any[],
  clips: any[],
  data: any,
  WATCHDOG_TIMEOUT_MS: number,
  sleepFn: (ms: number) => Promise<void> = sleep
) {
  let allTerminal = false;
  let lastActiveTimestamp = Date.now();

  while (!allTerminal) {
    let currentRenderJobs: any[] = [];
    
    // 1. Try Firebase / Local Queue
    try {
      currentRenderJobs = firebaseDb.getRenderJobsForJob(jobId);
    } catch {}

    // 2. Try Supabase
    if (currentRenderJobs.length === 0) {
      try {
        const { data: renderJobs } = await db.getSupabase()
          .from('render_jobs')
          .select('id, status, updated_at')
          .eq('job_id', jobId);
        if (renderJobs && renderJobs.length > 0) currentRenderJobs = renderJobs;
      } catch {}
    }

    const terminalStatuses = ['completed', 'failed', 'dead_letter'];
    const terminalJobs = currentRenderJobs.filter((rj: any) => terminalStatuses.includes(rj.status));
    const completedJobs = currentRenderJobs.filter((rj: any) => rj.status === 'completed');
    
    // Dynamic Progress Update (85% to 99% based on completed clips)
    if (expectedClips > 0) {
      const completionRatio = Math.min(completedJobs.length / expectedClips, 1);
      const dynamicProgress = Math.floor(85 + (completionRatio * 14)); // 85 -> 99
      try { await db.updateJob(jobId, { progress: dynamicProgress }); } catch(e) {}
    }

    if (terminalJobs.length >= expectedClips && currentRenderJobs.length > 0) {
      // All expected render jobs reached terminal state
      allTerminal = true;
      break;
    }

    // Watchdog Check
    let mostRecentUpdate = 0;
    if (currentRenderJobs.length > 0) {
      mostRecentUpdate = Math.max(...currentRenderJobs.map((rj: any) => new Date(rj.updated_at || Date.now()).getTime()));
    }
    
    if (mostRecentUpdate > lastActiveTimestamp) {
      lastActiveTimestamp = mostRecentUpdate;
    } else if (Date.now() - lastActiveTimestamp > WATCHDOG_TIMEOUT_MS) {
      console.error(`[Worker]: Watchdog timeout! No render jobs updated in 10 minutes for job ${jobId}.`);
      break;
    }

    await sleepFn(3000);
  }

  let finalRenderJobs: any[] = [];
  try { finalRenderJobs = firebaseDb.getRenderJobsForJob(jobId); } catch {}
  if (finalRenderJobs.length === 0) {
    try {
      const { data } = await db.getSupabase().from('render_jobs').select('id, status, clip_id').eq('job_id', jobId);
      if (data) finalRenderJobs = data;
    } catch {}
  }

  let finalClipsCheck: any[] = [];
  try {
    const fbClips = await firebaseDb.getClipsForJob(jobId);
    if (fbClips && fbClips.length > 0) finalClipsCheck = fbClips;
  } catch {}
  if (finalClipsCheck.length === 0) {
    try {
      const { data } = await db.getSupabase().from('clips').select('id, status, storage_path, video_url').in('id', dbClips.map((c: any) => c.id));
      if (data) finalClipsCheck = data;
    } catch {}
  }

  const uploadedClips = (finalClipsCheck || []).filter((c: any) => (c.status === 'uploaded' || c.status === 'completed') && (c.storage_path || c.video_url));
  const usedFallbackMode = clips.some((c: any) => c.isRecovery);
  const recoveryReason = clips.find((c: any) => c.recoveryReason)?.recoveryReason;

  // Compute Delivery Summary
  const deliverySummary = {
    schemaVersion: "1.0",
    expected: expectedClips,
    uploaded: uploadedClips.length,
    failed: expectedClips - uploadedClips.length
  };
  console.log(`[Worker]: Delivery Summary for ${jobId}:`, deliverySummary);

  // ─── Step 4.5: Synchronization Invariant with Resilient Reconciliation ──────────────────
  const completedRenderJobs = finalRenderJobs?.filter((rj: any) => rj.status === 'completed') || [];
  let outOfSync = completedRenderJobs.some((rj: any) => {
    const clip = finalClipsCheck?.find((c: any) => c.id === rj.clip_id);
    return !clip || (clip.status !== 'uploaded' && clip.status !== 'completed') || (!clip.storage_path && !clip.video_url);
  });

  if (outOfSync) {
    console.warn(`[Worker]: Potential outOfSync detected for ${jobId}. Attempting brief state reconciliation...`);
    await sleep(1500);
    try {
      const { data: reconciledClips } = await db.getSupabase().from('clips').select('id, status, storage_path, video_url').in('id', dbClips.map((c: any) => c.id));
      if (reconciledClips && reconciledClips.length > 0) {
        finalClipsCheck = reconciledClips;
        outOfSync = completedRenderJobs.some((rj: any) => {
          const clip = finalClipsCheck?.find((c: any) => c.id === rj.clip_id);
          return !clip || (clip.status !== 'uploaded' && clip.status !== 'completed') || (!clip.storage_path && !clip.video_url);
        });
        if (!outOfSync) {
          console.log(`[Worker]: Clip state successfully reconciled for ${jobId}.`);
        }
      }
    } catch (reconcileErr: any) {
      console.warn(`[Worker]: Reconciliation check error:`, reconcileErr.message);
    }
  }

  // ─── Step 4.6: Configurable Delivery Policy ───────────────────────
  type DeliveryPolicy = 'at_least_one' | 'all' | 'threshold';
  const deliveryPolicy: DeliveryPolicy = (process.env.PIPELINE_DELIVERY_POLICY as DeliveryPolicy) || data.deliveryPolicy || 'at_least_one';
  const deliveryThreshold = parseFloat(process.env.PIPELINE_DELIVERY_THRESHOLD || data.deliveryThreshold || '0.8');

  let isSuccess = false;
  let finalReason = undefined as string | undefined;

  if (outOfSync) {
    isSuccess = false;
    finalReason = 'INVARIANT_VIOLATION: A render job was marked completed but its associated clip is not uploaded.';
  } else if (deliveryPolicy === 'all') {
    isSuccess = uploadedClips.length === expectedClips && expectedClips > 0;
    finalReason = isSuccess ? (usedFallbackMode ? recoveryReason : undefined) : `Policy 'all' failed: Delivered ${uploadedClips.length} of ${expectedClips}.`;
  } else if (deliveryPolicy === 'threshold') {
    isSuccess = (uploadedClips.length / expectedClips) >= deliveryThreshold && expectedClips > 0;
    finalReason = isSuccess ? (usedFallbackMode ? recoveryReason : undefined) : `Policy 'threshold' failed: Delivered ${uploadedClips.length} of ${expectedClips} (Threshold: ${deliveryThreshold}).`;
  } else {
    // Default to 'at_least_one'
    isSuccess = uploadedClips.length > 0;
    finalReason = isSuccess ? (usedFallbackMode ? recoveryReason : undefined) : 'Pipeline executed successfully but delivery is 0.';
  }

  const finalStatus = isSuccess ? 'completed' : 'failed';

  return { finalStatus, finalReason, deliverySummary, finalClipsCheck, uploadedClips, usedFallbackMode };
}

// Start polling immediately when worker process is spawned
if (require.main === module) {
  startWorker().catch(err => {
    console.error('[Worker]: Fatal startup error:', err);
  });
}
