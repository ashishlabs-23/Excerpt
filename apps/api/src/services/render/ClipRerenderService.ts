import crypto from 'crypto';
import {
  getFormatProfile,
  PerceptionSnapshot,
  StrategyArena,
} from '@excerpt/clipping-core';
import { StorageService } from '../storageService';
import { DatabaseService } from '../supabaseService';
import { firebaseDb } from '../firebaseService';

export interface StageScopedRerenderRequest {
  clipId: string;
  userId: string;
  trimInSec?: number;
  trimOutSec?: number;
  aspectRatio?: string;
  framingMode?: string;
  captionPreset?: string;
  captionPosition?: 'top' | 'middle' | 'bottom';
  captionYPercent?: number;
  captionWords?: Array<{ word: string; start: number; end: number }>;
  speakerFocusId?: string;
  enableVoiceDenoise?: boolean;
  enableMicroSfx?: boolean;
  censorProfanity?: boolean;
}

export interface StageScopedRerenderResult {
  renderJobId: string;
  clipId: string;
  jobId: string;
  formatProfileId: string;
  usedCachedPerception: boolean;
  perceptionKey: string | null;
}

/**
 * Enqueues a stage-scoped clip re-render from persisted PerceptionSnapshot data
 * so boundary trims, caption edits, speaker focus changes, and format re-exports
 * do not re-run source download, transcription, or detection.
 */
export class ClipRerenderService {
  private storage = StorageService.getInstance();
  private db = new DatabaseService();

  async enqueueRerender(
    clip: any,
    req: StageScopedRerenderRequest
  ): Promise<StageScopedRerenderResult> {
    const jobId = clip.job_id || clip.jobId;
    if (!jobId) {
      throw new Error('Clip is missing parent job_id for stage-scoped re-render.');
    }

    const formatProfile = getFormatProfile(req.aspectRatio || clip.metadata?.format_profile || '9:16');
    const perceptionKey = clip.metadata?.perception_storage_key || `jobs/${jobId}/perception.v1.json`;
    let cachedSnapshot: PerceptionSnapshot | null = null;

    try {
      const exists = await this.storage.checkObjectExists(perceptionKey);
      if (exists) {
        const streamRes = await this.storage.getFileStream(perceptionKey);
        if (streamRes) {
          const chunks: Buffer[] = [];
          for await (const chunk of streamRes.stream as AsyncIterable<Buffer | string>) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          cachedSnapshot = JSON.parse(Buffer.concat(chunks).toString('utf8')) as PerceptionSnapshot;
        }
      }
    } catch {
      cachedSnapshot = null;
    }

    const rawStart = typeof req.trimInSec === 'number' && Number.isFinite(req.trimInSec)
      ? Math.max(0, req.trimInSec)
      : (typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0));
    const rawEnd = typeof req.trimOutSec === 'number' && Number.isFinite(req.trimOutSec)
      ? Math.max(rawStart + 1, req.trimOutSec)
      : (typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || rawStart + 30));

    const durationLimit = cachedSnapshot?.source?.durationSec;
    const endSec = typeof durationLimit === 'number' && durationLimit > 0
      ? Math.min(durationLimit, rawEnd)
      : rawEnd;
    const startSec = Math.min(rawStart, Math.max(0, endSec - 1));

    const framingMode = req.framingMode || clip.metadata?.framing_mode || 'smart_crop';
    const strategyEval = StrategyArena.evaluateStrategies(formatProfile.id, [
      {
        id: framingMode === 'fit_letterbox' ? 'fit_letterbox' : (framingMode === 'fit_headline' ? 'ambient_blur' : 'active_speaker_track'),
        subjectCoverage: 0.9,
        headroomSafety: 0.85,
        captionCollisionFree: 0.9,
        motionSmoothness: 0.88,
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

    const renderJobId = crypto.randomUUID();
    const payload = {
      clipId: req.clipId,
      jobId,
      userId: req.userId,
      startSec,
      endSec,
      aspectRatio: formatProfile.id,
      framingMode,
      selectedStrategy: strategyEval.winningStrategy.id,
      captionStyle: req.captionPreset || clip.metadata?.caption_style || 'submagic',
      captionPosition: req.captionPosition || 'bottom',
      captionYPercent: req.captionYPercent,
      words: req.captionWords || clip.metadata?.words || [],
      ...(req.captionWords ? {} : { wordsAreAbsolute: true }),
      ...(typeof req.enableVoiceDenoise === 'boolean' ? { enableVoiceDenoise: req.enableVoiceDenoise } : {}),
      ...(typeof req.enableMicroSfx === 'boolean' ? { enableMicroSfx: req.enableMicroSfx } : {}),
      ...(typeof req.censorProfanity === 'boolean' ? { censorProfanity: req.censorProfanity } : {}),
      speakerFocusId: req.speakerFocusId,
      perceptionStorageKey: cachedSnapshot ? perceptionKey : null,
      stageScopedRerender: true,
      sourceStorageKey: clip.metadata?.source_artifact?.source_storage_key || null,
      videoUrl: clip.metadata?.source_artifact?.source_video_url || null,
    };

    try {
      const { error: insertErr } = await this.db.getSupabase().from('render_jobs').insert({
        id: renderJobId,
        job_id: jobId,
        clip_id: req.clipId,
        status: 'pending',
        payload,
      });
      if (insertErr) {
        throw insertErr;
      }
    } catch {
      firebaseDb.createRenderJob({
        id: renderJobId,
        job_id: jobId,
        clip_id: req.clipId,
        user_id: req.userId,
        status: 'pending',
        payload,
      });
    }

    return {
      renderJobId,
      clipId: req.clipId,
      jobId,
      formatProfileId: formatProfile.id,
      usedCachedPerception: Boolean(cachedSnapshot),
      perceptionKey: cachedSnapshot ? perceptionKey : null,
    };
  }
}
