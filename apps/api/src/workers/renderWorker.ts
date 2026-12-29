import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import pLimit from 'p-limit';

// Load environment variables
const envPaths = [
  path.join(process.cwd(), '.env'),
  path.join(process.cwd(), '../../.env'),
  path.resolve(__dirname, '../../../../.env'),
];
const foundEnv = envPaths.find(p => fs.existsSync(p));
if (foundEnv) {
  dotenv.config({ path: foundEnv });
} else {
  dotenv.config();
}

import { DatabaseService } from '../services/supabaseService';
import { VideoProcessor, getBinaryPath } from '../services/videoProcessor';
import { StorageService } from '../services/storageService';
import { CaptionService } from '../services/captionService';
import { JobStateMachine, JobStatus } from '../utils/JobStateMachine';
import { installConsoleLogger, withLogContext } from '../services/logger';
import { ensureSourceVideo } from '../services/download/ensureSourceVideo';
import { GenerativeVisualEngine } from '../services/intelligence/GenerativeVisualEngine';

import { firebaseDb } from '../services/firebaseService';
import { JobFinalizerService } from '../services/render/JobFinalizerService';
import { StorageCapacityManager, storageCapacityManager } from '../services/StorageCapacityManager';
import { KinematicCropService } from '../services/media/KinematicCropService';
import { fetchPexelsVerticalClip } from '../services/media/StockBRollService';
import { getFormatProfile, StrategyArena, buildDeliveryReceipt, StrategyArenaResult } from '@excerpt/clipping-core';

const PHASE_E_BROLL_ENABLED = process.env.ENABLE_PHASE_E_BROLL === 'true';
const generativeVisualEngine = new GenerativeVisualEngine();

installConsoleLogger();

const db = new DatabaseService();
const processor = new VideoProcessor();
const storage = StorageService.getInstance();
const captionService = new CaptionService();
const workerInstanceId = `render-${os.hostname()}-${crypto.randomUUID()}`;

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function claimNextRenderJob() {
  const workerEnv = (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development'));
  
  // 1. Fast local / Firebase Queue Claim
  try {
    const localRenderJob = firebaseDb.claimRenderJob(workerInstanceId);
    if (localRenderJob) {
      console.log(`[RenderWorker]: ⚡ Claimed local render job ${localRenderJob.id} for job ${localRenderJob.job_id}`);
      return localRenderJob;
    }
  } catch {}

  // 2. Try Supabase RPC stored procedure (atomic — no TOCTOU race)
  try {
    const { data, error } = await db.getSupabase()
      .rpc('claim_next_render_job', { 
        worker_id_text: workerInstanceId,
        worker_env_text: workerEnv
      });
    if (!error && data && data.length > 0) return data[0];
  } catch (err: any) {}

  // Direct-table fallback removed: the RPC above is atomic and owns claim logic.
  // A non-atomic SELECT+UPDATE fallback creates a TOCTOU duplicate-ownership race.
  // If the RPC is unavailable, return null and let the poller retry.
  return null;
}

import { computeRenderCacheKey, RenderCacheKeyInput } from '../services/render/renderCacheKey';
export { computeRenderCacheKey, RenderCacheKeyInput };

export function isUnrecoverableCorruptMediaError(message: string): boolean {
  const text = String(message || '');
  return (
    /sample size\s+\d+\s+is too large/i.test(text) ||
    /sample size .* is too large/i.test(text) ||
    /invalid data found/i.test(text) ||
    /moov atom not found/i.test(text) ||
    /ebml header parsing failed/i.test(text) ||
    /error reading header/i.test(text)
  );
}

export function invalidateCorruptLocalCache(
  tempDir: string,
  contentHash?: string,
  videoUrl?: string
): void {
  const candidates: string[] = [];
  if (tempDir) {
    candidates.push(path.join(tempDir, 'input.mp4'));
  }
  if (contentHash && /^[a-zA-Z0-9_-]{6,128}$/.test(contentHash)) {
    candidates.push(
      path.resolve(process.cwd(), 'temp', 'cache', contentHash, 'input.mp4'),
      path.resolve(process.cwd(), 'temp', 'cache', contentHash, 'source.mp4'),
      path.resolve(process.cwd(), 'apps', 'api', 'temp', 'cache', contentHash, 'input.mp4'),
      path.resolve(process.cwd(), 'apps', 'api', 'temp', 'cache', contentHash, 'source.mp4')
    );
  }
  if (videoUrl) {
    try {
      const urlKey = typeof (processor as any)?.getCacheKey === 'function'
        ? (processor as any).getCacheKey(videoUrl)
        : crypto.createHash('md5').update(videoUrl).digest('hex').substring(0, 12);
      candidates.push(
        path.resolve(process.cwd(), 'temp', 'cache', urlKey, 'input.mp4'),
        path.resolve(process.cwd(), 'apps', 'api', 'temp', 'cache', urlKey, 'input.mp4')
      );
    } catch {}
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      if (fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
        console.warn(`[RenderWorker]: Invalidated corrupt local cache artifact: ${resolved}`);
      }
    } catch {}
  }
}

export async function processRenderJob(renderJob: any) {
  return withLogContext({ renderJobId: renderJob.id, jobId: renderJob.job_id }, async () => {
    console.log(`[RenderWorker]: Processing render job ${renderJob.id} for job ${renderJob.job_id}`);
    
    // Heartbeat loop
    let isCancelled = false;
    const heartbeatInterval = setInterval(async () => {
      try {
        await db.getSupabase()
          .from('render_worker_heartbeats')
          .upsert({ worker_id: workerInstanceId, last_heartbeat: new Date().toISOString(), status: 'rendering' });
        
        await db.updateRenderJob(renderJob.id, { locked_at: new Date().toISOString() });
      } catch (e) {
        console.warn('[RenderWorker]: Heartbeat failed', e);
      }
    }, 10000);

    const payload = renderJob.payload;
    const clipId = renderJob.clip_id;
    const clipStart = Number(payload.clipStart ?? payload.startSec ?? 0);
    const clipEnd = Number(payload.clipEnd ?? payload.endSec ?? 0);
    const clipWords = payload.clipWords ?? payload.words;
    const cropPlan = payload.cropPlan;
    const hookText: string = payload.hookText || '';
    const generationMode = (payload.generationMode as 'draft' | 'quality') || (payload.generation_mode as 'draft' | 'quality') || (process.env.RENDER_MODE === 'draft' ? 'draft' : 'quality');

    // ─── 0. Pre-render capacity reservation ────────────────────────────────────
    // Must happen BEFORE ensureSourceVideo/FFmpeg to block over-capacity renders.
    // The reservation is held atomically in Postgres so multiple workers share truth.
    const durationSec = (clipEnd ?? 0) - (clipStart ?? 0);
    const estimatedBytes = StorageCapacityManager.estimateRenderBytes(durationSec, generationMode);
    const reservation = await storageCapacityManager.requestReservation(
      estimatedBytes,
      renderJob.job_id,
      workerInstanceId
    );

    if (!reservation.canProceed) {
      // Storage is at capacity — defer without consuming compute
      console.warn(
        `[RenderWorker]: ⏸ Deferring render job ${renderJob.id} — storage capacity unavailable ` +
        `(reason=${reservation.reason}, effective=${reservation.effectiveUsageBytes ? (reservation.effectiveUsageBytes / (1024 * 1024)).toFixed(1) + ' MB' : 'unknown'})`
      );
      await db.updateRenderJob(renderJob.id, {
        status: 'storage_deferred',
        last_error: `Storage capacity unavailable: ${reservation.reason ?? 'CRITICAL_PRESSURE'}`,
      });
      clearInterval(heartbeatInterval);
      await db.getSupabase().from('render_worker_heartbeats').upsert({
        worker_id: workerInstanceId,
        last_heartbeat: new Date().toISOString(),
        status: 'idle',
      });
      return;
    }
    // ──────────────────────────────────────────────────────────────────────────
    
    // Path Normalization: Reconstruct absolute paths dynamically
    const tempDir = path.join(process.cwd(), 'temp', renderJob.job_id);
    const outputPath = path.join(tempDir, `clip-${clipId}.mp4`);
    const cleanOutputPath = path.join(tempDir, `clip-${clipId}-clean.mp4`);
    const assFilePath = path.join(tempDir, `subs-${clipId}.ass`);

    try {
      // Rescue missing ephemeral file using immutable source artifact
      const { videoPath, telemetry } = await ensureSourceVideo(
        renderJob.job_id,
        payload.sourceStorageKey || payload.videoUrl,
        tempDir,
        payload.contentHash
      );
      console.log(`[RenderWorker]: ensureSourceVideo resolved:`, JSON.stringify(telemetry));

      // Check Render Cache (L5)
      const urlToHash = payload.videoUrl || videoPath;
      const captionStyle = payload?.captionPolicy?.style || payload?.caption_style || payload?.caption_preset || payload?.captionStyle || 'submagic';
      const candidateHash = computeRenderCacheKey({
        urlToHash,
        clipStart,
        clipEnd,
        cropPlan,
        aspectRatio: payload.aspectRatio,
        framingMode: payload.framingMode,
        captionStyle,
        captionWords: clipWords,
        generationMode,
        hookText,
        censorProfanity: payload.censorProfanity === true,
        enableMicroSfx: payload.enableMicroSfx === true,
      });

      const cachedRender = (process.env.BYPASS_RENDER_CACHE === 'true' || payload.enableVoiceDenoise === true)
        ? null
        : await db.getRenderCache(candidateHash);
      if (cachedRender && cachedRender.storage_path) {
        console.log(`[RenderWorker]: ⚡ L5 Cache HIT for clip ${clipId}. Validating cached artifact before reuse...`);
        const cachedCheck = await storage.verifyPlayableArtifact(cachedRender.storage_path);
        const thumbOk = !cachedRender.thumbnail_path || (await storage.checkObjectExists(cachedRender.thumbnail_path));
        if (!cachedCheck.ok || !thumbOk) {
          console.warn(
            `[RenderWorker]: L5 Cache artifact invalid for ${clipId} (${cachedCheck.reason || 'thumbnail missing'}). Falling back to fresh render.`
          );
        } else {
          const cacheFormatProfile = getFormatProfile(payload.aspectRatio);
          const cacheReceipt = buildDeliveryReceipt({
            clipId,
            jobId: renderJob.job_id,
            formatProfileId: cacheFormatProfile.id,
            observedWidth: cacheFormatProfile.width,
            observedHeight: cacheFormatProfile.height,
            observedDurationSec: Math.max(1, Number((clipEnd - clipStart).toFixed(3))),
            hasVideoStream: true,
            hasAudioStream: true,
            hasFtyp: true,
            mimeType: cachedCheck.contentType || 'video/mp4',
            supportsRange206: cachedCheck.supportsRange,
            captionVerified: true,
            thumbnailVerified: thumbOk,
          });
          const { data: existingCachedClip } = await db.getSupabase().from('clips').select('metadata').eq('id', clipId).single();
          await db.getSupabase().from('clips').update({
            storage_path: cachedRender.storage_path,
            thumbnail_url: cachedRender.thumbnail_path,
            status: 'uploaded',
            metadata: {
              ...(existingCachedClip?.metadata || {}),
              delivery_receipt: cacheReceipt,
              cache_hit_validated: true,
            },
          }).eq('id', clipId);

          await db.updateRenderJob(renderJob.id, { status: 'completed' });

          // P4.4 Event-driven render fan-in
          try {
            const fanIn = await db.checkAndFinalizeRenderFanIn(renderJob.job_id);
            if (fanIn.claimed) {
              await JobFinalizerService.finalizeJob(db, renderJob.job_id);
            }
          } catch (fanInErr: any) {
            console.warn(`[RenderWorker]: Fan-in check error: ${fanInErr.message}`);
          }
          return;
        }
      }

      const cropMsStart = Date.now();
      let cropMs = 0;
      let captionMs = 0;
      let uploadMs = 0;

      // 1. Single-Pass High-Speed Render with Burned Captions
      let hasCaptions = false;
      const wordsToCaption = clipWords;

      // P6.2: Compulsory Caption Contract Policy
      const captionPolicy = (renderJob.payload as any)?.captionPolicy || {
        required: true,
        style: (renderJob.payload as any)?.caption_style || (renderJob.payload as any)?.caption_preset || (renderJob.payload as any)?.captionStyle || 'submagic',
        allowUncaptionedFallback: false,
      };
      const isCaptionRequired: boolean = captionPolicy.required !== false;
      const allowFallback: boolean = captionPolicy.allowUncaptionedFallback === true;

      const clipDurationSec = clipEnd - clipStart;
      const actualRenderedDurationSec = clipDurationSec;

      if (wordsToCaption && wordsToCaption.length > 0) {
        try {
          fs.mkdirSync(path.dirname(assFilePath), { recursive: true });

          // 1. Sort raw words strictly ascending by source start timestamp
          const sortedRawWords = [...wordsToCaption]
            .filter((w: any) => typeof w.start === 'number' && typeof w.end === 'number' && (w.word || w.text) && String(w.word || w.text).trim().length > 0)
            .sort((a: any, b: any) => a.start - b.start);

          // Contract: clipWords carry source-media timestamps (wordsAreAbsolute: true).
          // Fallback to auto-detection if flag is missing:
          const explicitAbsolute = (renderJob.payload as any)?.wordsAreAbsolute;
          const wordsLookAbsolute = (clipStart > 0.5 && sortedRawWords.some((w: any) => Number(w.start) >= clipStart * 0.5)) ||
            sortedRawWords.some((w: any) => Number(w.start) >= clipDurationSec);
          const wordsAreAbsolute: boolean = explicitAbsolute !== undefined ? explicitAbsolute === true : (clipStart > 0.5 ? wordsLookAbsolute : true);

          // 3. Canonical Word Intersection: retain only if word.end > clipStart AND word.start < clipEnd
          const relativeWords: any[] = [];
          for (const w of sortedRawWords) {
            const rawStart = Number(w.start);
            const rawEnd = Number(w.end);
            const wordText = String(w.word || w.text).trim();

            if (wordsAreAbsolute) {
              if (rawEnd > clipStart && rawStart < clipEnd) {
                const relativeStart = Math.max(0, Number((rawStart - clipStart).toFixed(3)));
                const relativeEnd = Math.min(clipDurationSec, Number((rawEnd - clipStart).toFixed(3)));
                if (relativeEnd > relativeStart) {
                  relativeWords.push({ ...w, word: wordText, start: relativeStart, end: relativeEnd });
                }
              }
            } else {
              // Legacy path: words already 0-relative
              if (rawEnd > 0 && rawStart < clipDurationSec) {
                const relativeStart = Math.max(0, Number(rawStart.toFixed(3)));
                const relativeEnd = Math.min(clipDurationSec, Number(rawEnd.toFixed(3)));
                if (relativeEnd > relativeStart) {
                  relativeWords.push({ ...w, word: wordText, start: relativeStart, end: relativeEnd });
                }
              }
            }
          }

          // Invariant: strictly chronological relative words
          relativeWords.sort((a, b) => a.start - b.start);

          if (relativeWords.length > 0) {
            const requestedStyle = (renderJob.payload as any)?.caption_style
              || (renderJob.payload as any)?.caption_preset
              || (renderJob.payload as any)?.captionStyle
              || captionPolicy.style
              || 'submagic';
            const is169 = payload.aspectRatio === '16:9' || payload.aspectRatio === '1920-1080';
            const effectiveFraming = (payload.framingMode as string) || (is169 ? 'widescreen' : 'smart_crop');
            const headline = (renderJob.payload as any)?.hookText || (renderJob.payload as any)?.title || '';

            captionService.generateASS(
              relativeWords,
              assFilePath,
              requestedStyle,
              clipDurationSec,
              {
                aspectRatio: is169 ? '16:9' : '9:16',
                framingMode: effectiveFraming,
                headlineText: (effectiveFraming === 'fit_headline') ? headline : undefined,
                speakerFaces: payload.faceData,
                position: (payload as any).captionPosition,
                yPercent: typeof (payload as any).captionYPercent === 'number' ? (payload as any).captionYPercent : undefined,
                language: (payload as any).language,
                brandPreset: (payload as any).brandPreset,
                censorProfanity: payload.censorProfanity === true,
              }
            );
            hasCaptions = true;
          }
        } catch (capGenErr: any) {
          if (isCaptionRequired && !allowFallback) {
            throw new Error(`[RenderWorker]: Terminal failure - Caption generation failed (${capGenErr.message}) under compulsory caption contract.`);
          }
          console.warn(`[RenderWorker]: Caption script generation failed (${capGenErr.message}), proceeding without captions.`);
        }
      }

      if (isCaptionRequired && !allowFallback && wordsToCaption && wordsToCaption.length > 0 && (!hasCaptions || !fs.existsSync(assFilePath))) {
        throw new Error(`[RenderWorker]: Terminal failure - Captions required for clip ${clipId} with spoken words, but ASS subtitles file was not produced.`);
      }

      let renderedClips: { videoPath: string; startSec: number; durationSec: number; layout?: string }[] = [];
      let bRollDir: string | undefined;

      // ── Phase E: Contextual B-Roll Preparation (Gate: ENABLE_PHASE_E_BROLL=true) ──
      if (PHASE_E_BROLL_ENABLED) {
        try {
          // Contract: all clipWords carry source-media timestamps (wordsAreAbsolute: true per payload contract).
          const wordsAreAbsoluteForBRoll: boolean = (renderJob.payload as any)?.wordsAreAbsolute === true;
          const relWordsForBRoll = (clipWords || []).map((w: any) => ({
            word: w.word || '',
            start: wordsAreAbsoluteForBRoll ? Math.max(0, (w.start ?? 0) - clipStart) : Math.max(0, w.start ?? 0),
            end: wordsAreAbsoluteForBRoll ? Math.max(0, (w.end ?? 0) - clipStart) : Math.max(0, w.end ?? 0),
          }));

          const bRollMoments = generativeVisualEngine.planBRollMoments(
            relWordsForBRoll,
            0,
            clipDurationSec
          );

          if (bRollMoments.length > 0) {
            bRollDir = path.join(tempDir, `broll-${clipId}`);
            const synthesisLimit = pLimit(2);
            renderedClips = await Promise.all(
              bRollMoments.map((moment) =>
                synthesisLimit(async () => {
                  const bRollPath = await generativeVisualEngine.generateLocalBRollClip(moment, bRollDir!);
                  return { videoPath: bRollPath, startSec: moment.startSec, durationSec: moment.durationSec, layout: moment.layout };
                })
              )
            );
            console.log(`[RenderWorker]: Phase E — ${renderedClips.length} B-Roll clips prepared for unified render.`);
          }
        } catch (phaseEErr: any) {
          console.warn(`[RenderWorker]: Phase E non-fatal B-Roll prep warning: ${phaseEErr.message}`);
        }
      }

      // Opt-in free Pexels vertical stock B-roll (dormant unless enableStockBRoll === true && PEXELS_API_KEY is set)
      if (payload.enableStockBRoll === true && !process.env.PEXELS_API_KEY) {
        console.warn('[RenderWorker]: enableStockBRoll requested but PEXELS_API_KEY is unset; skipping stock B-roll.');
      } else if (payload.enableStockBRoll === true && process.env.PEXELS_API_KEY && renderedClips.length === 0) {
        try {
          const brollQuery = String(payload.stockBRollQuery || hookText || payload.title || '').trim();
          const brollOutPath = path.join(path.dirname(outputPath), `stock-broll-${clipId}.mp4`);
          const fetched = brollQuery ? await fetchPexelsVerticalClip(brollQuery, brollOutPath) : null;
          if (fetched) {
            renderedClips.push({
              videoPath: fetched.videoPath,
              startSec: Math.min(2, Math.max(0.5, clipDurationSec / 3)),
              durationSec: Math.min(4, fetched.durationSec, Math.max(1.5, clipDurationSec / 2)),
            });
          }
        } catch (brollErr: any) {
          console.warn(`[RenderWorker]: Optional stock B-roll skipped: ${brollErr.message}`);
        }
      }

      console.log(`[RenderWorker]: Executing unified single-pass render (${generationMode}) for clip ${clipId} (clean + captioned)...`);
      const renderStart = Date.now();
      const subtitleToBurn = (hasCaptions && fs.existsSync(assFilePath)) ? assFilePath : undefined;

      const formatProfile = getFormatProfile(payload.aspectRatio);
      const is169 = formatProfile.id === '1920-1080';
      let effectiveFramingMode: string = (payload.framingMode as string) || (is169 ? 'widescreen' : 'smart_crop');
      let effectiveCropPlan = cropPlan;
      let arenaDecision: StrategyArenaResult | null = null;
      if (!is169 && payload.faceData && (payload.enableKinematicCrop || payload.kinematic) && effectiveFramingMode !== 'fit_headline' && effectiveFramingMode !== 'fit_letterbox') {
        try {
          const kinematicCropService = new KinematicCropService();
          const dims = await processor.getVideoDimensions(videoPath).catch(() => ({ width: 1920, height: 1080 }));
          const targetW = formatProfile.width;
          const targetH = formatProfile.height;
          const trajectory = kinematicCropService.computeTrajectory(
            payload.faceData,
            dims.width,
            dims.height,
            targetW,
            targetH
          );
          const kinematicFilter = kinematicCropService.buildCropFilterFromTrajectory(
            trajectory,
            targetW,
            targetH
          );

          // Pre-render StrategyArena gate for automatic framing
          const hasFaces = Array.isArray(payload.faceData) && payload.faceData.length > 0;
          const arenaResult = StrategyArena.evaluateStrategies(formatProfile.id, [
            {
              id: 'active_speaker_track',
              subjectCoverage: hasFaces ? 0.90 : 0.40,
              headroomSafety: hasFaces ? 0.88 : 0.60,
              captionCollisionFree: 0.90,
              motionSmoothness: trajectory.keyframes.length <= 1 ? 1.0 : 0.85,
              continuityScore: 0.88,
            },
            {
              id: 'fit_letterbox',
              subjectCoverage: 1.0,
              headroomSafety: 1.0,
              captionCollisionFree: 1.0,
              motionSmoothness: 1.0,
              continuityScore: 1.0,
            },
          ]);
          arenaDecision = arenaResult;

          if (arenaResult.winningStrategy.id === 'fit_letterbox' || arenaResult.winningStrategy.id === 'ambient_blur') {
            effectiveFramingMode = arenaResult.winningStrategy.id;
            effectiveCropPlan = null;
            console.log(`[RenderWorker]: StrategyArena selected safe fallback '${effectiveFramingMode}' for clip ${clipId}`);
          } else {
            effectiveCropPlan = { ...(cropPlan || {}), kinematicFilter, strategyArena: arenaResult.winningStrategy };
            console.log(`[RenderWorker]: AutoFlip kinematic filter generated for clip ${clipId}`);
          }
        } catch (kErr: any) {
          console.warn(`[RenderWorker]: Kinematic crop generation skipped: ${kErr.message}`);
        }
      }

      const encodeCleanCopy = process.env.ENABLE_CLEAN_CLIP_UPLOAD === 'true';
      await processor.renderSinglePassClip({
        inputPath: videoPath,
        outputPath: outputPath,
        cleanOutputPath: encodeCleanCopy ? cleanOutputPath : undefined,
        start: clipStart,
        duration: clipDurationSec,
        cropPlan: (is169 || effectiveFramingMode === 'fit_headline' || effectiveFramingMode === 'fit_letterbox') ? null : effectiveCropPlan,
        subtitlePath: subtitleToBurn,
        bRollClips: renderedClips.length > 0 ? renderedClips : undefined,
        hookText: (PHASE_E_BROLL_ENABLED && hookText) ? hookText : undefined,
        totalDurationSec: actualRenderedDurationSec,
        generationMode,
        aspectRatio: is169 ? '16:9' : ((payload.aspectRatio as '9:16' | '1:1' | '16:9') || '9:16'),
        framingMode: effectiveFramingMode,
        enableVoiceDenoise: payload.enableVoiceDenoise === true,
        enableMicroSfx: payload.enableMicroSfx === true,
        sfxCues: payload.enableMicroSfx === true
          ? (Array.isArray(payload.sfxCues) && payload.sfxCues.length > 0
            ? payload.sfxCues
            : [
                { file: 'whoosh_soft.wav', atMs: 0, volume: 0.22 },
                ...(clipDurationSec > 3 ? [{ file: 'pop_subtle.wav', atMs: 1200, volume: 0.18 }] : []),
              ])
          : undefined,
      });
      cropMs = Date.now() - renderStart;
      captionMs = 0; // Unified into single pass

      if (isCaptionRequired && !allowFallback && wordsToCaption && wordsToCaption.length > 0 && (!hasCaptions || !fs.existsSync(assFilePath))) {
        throw new Error(`[RenderWorker]: Terminal failure - Subtitle burn-in bypassed for clip ${clipId} under compulsory caption contract.`);
      }

      // Ensure clean copy exists even if fallback occurred
      if (!fs.existsSync(cleanOutputPath) && fs.existsSync(outputPath)) {
        try { fs.copyFileSync(outputPath, cleanOutputPath); } catch {}
      }

      if (bRollDir) {
        try { fs.rmSync(bRollDir, { recursive: true, force: true }); } catch {}
      }

      // 2. Local FFprobe Stream, Dimension, Duration & MP4 ftyp Verification Gate
      console.log(`[RenderWorker]: Running local ffprobe + container check for clip ${clipId}...`);
      const { execFile } = require('child_process');
      const util = require('util');
      const execFileAsync = util.promisify(execFile);
      const ffprobeBin = getBinaryPath('ffprobe');
      let probedWidth = formatProfile.width;
      let probedHeight = formatProfile.height;
      let probedDuration = clipDurationSec;
      let hasAudioStream = false;
      try {
        // Verify MP4 ftyp container signature
        const fdHeader = fs.openSync(outputPath, 'r');
        const headerBuf = Buffer.alloc(16);
        const bytesRead = fs.readSync(fdHeader, headerBuf, 0, 16, 0);
        fs.closeSync(fdHeader);
        if (bytesRead < 12 || headerBuf.subarray(4, 8).toString('ascii') !== 'ftyp') {
          throw new Error('Container check failed: rendered output is missing MP4 ftyp header.');
        }

        const { stdout } = await execFileAsync(ffprobeBin, [
          '-v', 'error',
          '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt:format=duration',
          '-of', 'json',
          outputPath
        ]);
        const probe = JSON.parse(stdout || '{}');
        const streamsList: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; pix_fmt?: string }> =
          Array.isArray(probe.streams) ? probe.streams : [];
        const videoStream = streamsList.find(s => s.codec_type === 'video');
        if (!videoStream) {
          throw new Error('Local stream check failed: No video stream detected in rendered clip.');
        }
        if (
          typeof videoStream.width === 'number' &&
          typeof videoStream.height === 'number' &&
          (videoStream.width !== formatProfile.width || videoStream.height !== formatProfile.height)
        ) {
          throw new Error(
            `Dimension check failed: expected ${formatProfile.width}x${formatProfile.height}, got ${videoStream.width}x${videoStream.height}.`
          );
        }
        const probedDurationVal = Number(probe.format?.duration);
        if (!Number.isFinite(probedDurationVal) || probedDurationVal <= 0) {
          throw new Error(`Duration check failed: invalid probed duration (${probe.format?.duration}).`);
        }
        probedWidth = typeof videoStream.width === 'number' ? videoStream.width : formatProfile.width;
        probedHeight = typeof videoStream.height === 'number' ? videoStream.height : formatProfile.height;
        probedDuration = probedDurationVal;
        hasAudioStream = streamsList.some(s => s.codec_type === 'audio');
        const streamTypes = streamsList.map(s => s.codec_type).filter(Boolean);
        console.log(
          `[RenderWorker]: Local FFprobe verified for ${clipId}: [${streamTypes.join(', ')}] ` +
          `${videoStream.width}x${videoStream.height} ${probedDuration.toFixed(2)}s`
        );
      } catch (ffErr: any) {
        throw new Error(`Clip validation failed: ffprobe error on ${outputPath}: ${ffErr.message}`);
      }

      await db.updateClipStatus(clipId, 'rendered');

      // 3. Thumbnail Generation
      const thumbnailPath = path.join(tempDir, `thumb-${clipId}.jpg`);
      await processor.generateThumbnail(outputPath, thumbnailPath, 1);

      // 3b. Settle Storage Reservation with Actual Rendered Size
      // Measures actual bytes of all produced deliverables before initiating upload
      let actualRenderedBytes = 0;
      if (fs.existsSync(outputPath)) actualRenderedBytes += fs.statSync(outputPath).size;
      if (fs.existsSync(cleanOutputPath)) actualRenderedBytes += fs.statSync(cleanOutputPath).size;
      if (fs.existsSync(thumbnailPath)) actualRenderedBytes += fs.statSync(thumbnailPath).size;

      if (reservation.reservationId) {
        const settleResult = await storageCapacityManager.settleReservation(
          reservation.reservationId,
          actualRenderedBytes
        );
        if (!settleResult.success) {
          throw new Error(
            `Render aborted before upload: actual artifact size (${(actualRenderedBytes / (1024 * 1024)).toFixed(1)} MB) ` +
            `exceeds admission ceiling (${settleResult.reason})`
          );
        }
      }

      // 4. Upload Assets to Storage
      await db.updateClipStatus(clipId, 'uploading');
      await db.updateRenderJob(renderJob.id, { status: 'uploading' });

      const uploadStart = Date.now();
      const storageKey = `jobs/${renderJob.job_id}/${clipId}.mp4`;
      const cleanStorageKey = `jobs/${renderJob.job_id}/${clipId}-clean.mp4`;
      const thumbStorageKey = `jobs/${renderJob.job_id}/${clipId}.jpg`;

      const uploadClean = process.env.ENABLE_CLEAN_CLIP_UPLOAD === 'true' && fs.existsSync(cleanOutputPath);
      const uploadTasks: [Promise<string>, Promise<string | undefined>, Promise<string>] = [
        storage.uploadFile(outputPath, storageKey),
        uploadClean
          ? storage.uploadFile(cleanOutputPath, cleanStorageKey)
          : Promise.resolve(undefined),
        storage.uploadFile(thumbnailPath, thumbStorageKey)
      ];

      const [videoUrl, cleanVideoUrl, thumbUrl] = await Promise.all(uploadTasks);
      uploadMs = Date.now() - uploadStart;

      // 4b. Post-Upload Delivery & Byte-Range Playback Verification Gate
      const deliveryCheck = await storage.verifyPlayableArtifact(storageKey);
      if (!deliveryCheck.ok) {
        throw new Error(`Post-upload delivery validation failed for ${clipId}: ${deliveryCheck.reason}`);
      }

      const deliveryReceipt = buildDeliveryReceipt({
        clipId,
        jobId: renderJob.job_id,
        formatProfileId: formatProfile.id,
        observedWidth: probedWidth,
        observedHeight: probedHeight,
        observedDurationSec: Number(probedDuration.toFixed(3)),
        hasVideoStream: true,
        hasAudioStream,
        hasFtyp: true,
        mimeType: deliveryCheck.contentType || 'video/mp4',
        supportsRange206: deliveryCheck.supportsRange,
        captionVerified: hasCaptions && fs.existsSync(outputPath),
        thumbnailVerified: fs.existsSync(thumbnailPath),
      });

      const strategyDecision = arenaDecision
        ? {
            winningStrategy: arenaDecision.winningStrategy.id,
            constrained: arenaDecision.constrained,
            rejectionReasons: arenaDecision.winningStrategy.rejectionReasons,
          }
        : { winningStrategy: effectiveFramingMode, constrained: false, rejectionReasons: [] };

      // 5. Update Clip in Local Queue & DB with Media Render Artifacts
      try {
        const queue = firebaseDb.readQueue();
        if (queue.clips && queue.clips[clipId]) {
          queue.clips[clipId] = {
            ...queue.clips[clipId],
            storage_path: storageKey,
            video_url: videoUrl,
            thumbnail_url: thumbUrl,
            status: 'uploaded',
            metadata: {
              ...(queue.clips[clipId].metadata || {}),
              ...(cleanVideoUrl ? {
                video_clean_storage_key: cleanStorageKey,
                video_clean_url: cleanVideoUrl,
              } : {}),
              video_captioned_storage_key: storageKey,
              video_captioned_url: videoUrl,
              caption_burned: hasCaptions,
              caption_verified: hasCaptions && fs.existsSync(outputPath),
              caption_policy: captionPolicy,
              delivery_receipt: deliveryReceipt,
              strategy_decision: strategyDecision,
              source_artifact: {
                source_storage_key: (renderJob.payload as any)?.sourceStorageKey || null,
                source_video_url: (renderJob.payload as any)?.videoUrl || null,
              },
            },
            updated_at: new Date().toISOString(),
          };
          firebaseDb.writeQueue(queue);
        }
      } catch {}

      try {
        const { data: existingClip } = await db.getSupabase().from('clips').select('metadata').eq('id', clipId).single();
        const mergedMeta = {
          ...(existingClip?.metadata || {}),
          video_clean_storage_key: cleanStorageKey,
          video_clean_url: cleanVideoUrl,
          video_captioned_storage_key: storageKey,
          video_captioned_url: videoUrl,
          caption_burned: hasCaptions,
          caption_verified: hasCaptions && fs.existsSync(outputPath),
          caption_policy: captionPolicy,
          delivery_receipt: deliveryReceipt,
          strategy_decision: strategyDecision,
          render_artifacts: {
            video_clean_url: cleanVideoUrl,
            video_captioned_url: videoUrl,
            thumbnail_url: thumbUrl,
          },
          source_artifact: {
            source_storage_key: (renderJob.payload as any)?.sourceStorageKey || null,
            source_video_url: (renderJob.payload as any)?.videoUrl || null,
          },
        };
        const { data: updatedClipData, error: clipUpdateErr } = await db.getSupabase().from('clips').update({
          storage_path: storageKey,
          video_url: videoUrl,
          thumbnail_url: thumbUrl,
          status: 'uploaded',
          metadata: mergedMeta,
        }).eq('id', clipId).select();

        console.log(`[RenderWorker]: Clip DB Update Result for ${clipId}:`, {
          success: Boolean(updatedClipData && updatedClipData.length > 0),
          count: updatedClipData?.length || 0,
          error: clipUpdateErr?.message || null,
          storageKey,
          cleanStorageKey,
        });
      } catch (dbErr: any) {
        console.warn(`[RenderWorker]: Clip Supabase update fallback:`, dbErr.message);
      }

      // Save to Render Cache
      if (payload.enableVoiceDenoise !== true) {
        try {
          await db.setRenderCache({
            candidate_hash: candidateHash,
            storage_path: storageKey,
            thumbnail_path: thumbStorageKey
          });
        } catch {}
      }

      // 6. Cleanup Local Temp Files (Eager unlinking to prevent disk leaks)
      try {
        if (fs.existsSync(cleanOutputPath)) fs.unlinkSync(cleanOutputPath);
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
        if (fs.existsSync(thumbnailPath)) fs.unlinkSync(thumbnailPath);
        if (fs.existsSync(assFilePath)) fs.unlinkSync(assFilePath);
      } catch (err) {
        console.warn(`[RenderWorker]: Cleanup warning:`, err);
      }

      // Atomic Finalization
      await db.updateClipStatus(clipId, 'uploaded');
      await db.updateRenderJob(renderJob.id, { status: 'completed', clip_id: clipId });
      
      // Save Render Metrics (keep table columns schema-safe)
      const renderTelemetry = {
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        durationMs: cropMs + captionMs + uploadMs,
        hwAccel: process.env.EXCERPT_HW_ACCEL || (process.env.NODE_ENV === 'production' ? 'cpu' : 'qsv'),
        detectorBackend: payload?.cropPlan?.detector_backend || payload?.cropPlan?.detection_backend || null,
        fallbackUsed: Boolean(payload?.cropPlan?.fallback_used),
      };
      console.log(`[RenderWorker]: Telemetry for clip ${clipId}: ${JSON.stringify(renderTelemetry)}`);
      await db.saveRenderMetrics({
        job_id: renderJob.job_id,
        clip_id: clipId,
        crop_ms: cropMs,
        caption_ms: captionMs,
        upload_ms: uploadMs,
        total_ms: cropMs + captionMs + uploadMs
      });

      // P4.4 Event-driven render fan-in
      try {
        const fanIn = await db.checkAndFinalizeRenderFanIn(renderJob.job_id);
        if (fanIn.claimed) {
          await JobFinalizerService.finalizeJob(db, renderJob.job_id);
        }
      } catch (fanInErr: any) {
        console.warn(`[RenderWorker]: Fan-in check error: ${fanInErr.message}`);
      }

      // 7. Cleanup Job Temp Directory ONLY if ALL render jobs for this job are done
      try {
        let hasPending = false;
        try {
          const localJobs = firebaseDb.getRenderJobsForJob(renderJob.job_id);
          hasPending = localJobs.some((j: any) =>
            ['pending', 'queued', 'rendering', 'uploading'].includes(j.status) && j.id !== renderJob.id
          );
        } catch {}

        if (!hasPending) {
          try {
            const { data: pendingJobs, error } = await db.getSupabase()
              .from('render_jobs')
              .select('id')
              .eq('job_id', renderJob.job_id)
              .in('status', ['pending', 'queued', 'rendering']);

            if (!error && pendingJobs && pendingJobs.length > 0) {
              hasPending = true;
            }
          } catch {}
        }

        if (!hasPending) {
          if (fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true });
            console.log(`[RenderWorker]: 🧹 Cleaned up job temp directory: ${tempDir}`);
          }
        } else {
          console.log(`[RenderWorker]: ⏳ Preserving ${tempDir}; sibling render jobs still active for job ${renderJob.job_id}`);
        }
      } catch (cleanErr: any) {
        console.warn(`[RenderWorker]: Job temp cleanup warning: ${cleanErr.message}`);
      }

      console.log(`[RenderWorker]: Completed render job ${renderJob.id}`);
    } catch (err: any) {
      console.error(`[RenderWorker]: Render job failed:`, err);
      await db.updateClipStatus(clipId, 'failed');

      const attemptCount = Math.max(1, Number(renderJob.attempt_count) || 1);
      const errorMessage = String(err?.message || err);
      const isCorruptMedia = isUnrecoverableCorruptMediaError(errorMessage);
      if (isCorruptMedia) {
        invalidateCorruptLocalCache(tempDir, payload?.contentHash, payload?.videoUrl);
      }

      if (isCorruptMedia || attemptCount >= 3) {
        try {
          await db.getSupabase().from('render_dead_letters').insert({
            render_job_id: renderJob.id,
            job_id: renderJob.job_id,
            payload: renderJob.payload,
            final_error: errorMessage,
          });
        } catch {}
        await db.updateRenderJob(renderJob.id, {
          status: 'failed',
          last_error: errorMessage,
          attempt_count: attemptCount,
        });
        try {
          const fanIn = await db.checkAndFinalizeRenderFanIn(renderJob.job_id);
          if (fanIn.claimed) {
            await JobFinalizerService.finalizeJob(db, renderJob.job_id);
          }
        } catch (fanInErr: any) {
          console.warn(`[RenderWorker]: Fan-in check error on failure: ${fanInErr.message}`);
        }
      } else {
        await db.updateRenderJob(renderJob.id, {
          status: 'retrying',
          last_error: errorMessage,
          locked_by: null,
          attempt_count: attemptCount,
        });
      }

      await db.logProductionFailure({
        job_id: renderJob.job_id,
        clip_id: clipId,
        error_message: errorMessage,
        stack_trace: err?.stack,
        component: 'renderWorker',
      });
    } finally {
      clearInterval(heartbeatInterval);
      // Always release the storage reservation (success, failure, or cancellation)
      if (reservation.reservationId) {
        await storageCapacityManager.releaseReservation(reservation.reservationId);
      }
      try {
        await db.getSupabase()
          .from('render_worker_heartbeats')
          .upsert({ worker_id: workerInstanceId, last_heartbeat: new Date().toISOString(), status: 'idle' });
      } catch {}
    }
  });
}

async function startPolling() {
  console.log(`[RenderWorker]: Started rendering worker ${workerInstanceId}. Waiting for render jobs...`);
  
  // Initial heartbeat
  await db.getSupabase()
    .from('render_worker_heartbeats')
    .upsert({ worker_id: workerInstanceId, last_heartbeat: new Date().toISOString(), status: 'idle' });

  let loops = 0;
  while (true) {
    try {
      if (loops % 30 === 0) {
        const reclaimed = await db.reclaimOrphanedRenderJobs(10 * 60000);
        if (reclaimed.length > 0) {
          console.log(`[RenderWorker]: 🧹 Sweeper reclaimed ${reclaimed.length} orphaned render jobs.`);
        }
      }
      loops++;

      const renderJob = await claimNextRenderJob();
      if (renderJob) {
        await processRenderJob(renderJob);
      } else {
        await sleep(2000);
      }
    } catch (err: any) {
      console.error('[RenderWorker]: Polling loop error:', err.message);
      await sleep(5000);
    }
  }
}

if (require.main === module) {
  startPolling();
}
