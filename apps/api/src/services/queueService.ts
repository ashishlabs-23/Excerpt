import crypto from 'crypto';
import { firebaseDb } from './firebaseService';
import { DatabaseService } from './supabaseService';
import { hydrateJobStatusFromDb } from './jobResultMapper';

const supabaseDb = new DatabaseService();

/**
 * Hybrid Queue Service
 * Primary Queue Engine: Supabase PostgreSQL (polled directly by videoWorker/renderWorker)
 * Primary UI/Realtime: Firestore / Firebase (for instant real-time client subscriptions)
 */
export class QueueService {
  constructor() {
    console.log('[QueueService]: Resilient Firestore+Supabase Queue initialized');
  }

  async addJob(data: { 
    videoUrl: string; 
    numClips?: number; 
    intent?: string; 
    avoidSimilarClips?: string; 
    userId: string; 
    generationMode?: 'draft' | 'quality';
    targetDuration?: number;
    minDuration?: number;
    maxDuration?: number;
    durationPolicy?: any;
    aspectRatio?: '9:16' | '16:9' | '1080-1920' | '1920-1080' | string;
    framingMode?: string;
    caption_style?: string;
    captionPreset?: string;
    momentPrompt?: string;
  }) {
    if (!data.userId) {
      throw new Error('user_id is required to create a job.');
    }

    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();
    const workerEnv = process.env.WORKER_ENV || 'development';

    const jobRecord = {
      id: jobId,
      userId: data.userId,
      user_id: data.userId,
      videoUrl: data.videoUrl,
      video_url: data.videoUrl,
      youtube_url: data.videoUrl,
      numClips: data.numClips || 3,
      num_clips: data.numClips || 3,
      status: 'queued' as const,
      environment: workerEnv,
      progress: 0,
      payload: {
        intent: data.intent || 'viral',
        avoidSimilarClips: data.avoidSimilarClips || 'balanced',
        generation_mode: data.generationMode || 'draft',
        targetDuration: data.targetDuration,
        minDuration: data.minDuration,
        maxDuration: data.maxDuration,
        durationPolicy: data.durationPolicy,
        aspectRatio: data.aspectRatio || '9:16',
        framingMode: data.framingMode || 'smart_crop',
        caption_style: data.caption_style || data.captionPreset || 'submagic',
        captionPreset: data.captionPreset || data.caption_style || 'submagic',
      },
      createdAt: now,
      updatedAt: now,
      created_at: now,
      updated_at: now,
    };

    let firestoreCreated = false;

    // 1. Write to Firestore (UI subscription & client document state)
    try {
      await firebaseDb.createJob(jobRecord);
      firestoreCreated = true;
      console.log(`[QueueService]: Job ${jobId} written to Firestore`);
    } catch (fbErr: any) {
      console.warn(`[QueueService]: Firestore write non-fatal warning: ${fbErr.message}`);
    }

    // 2. Mirror to Supabase only when not running in Firebase-only mode
    if (process.env.DB_PROVIDER !== 'firebase') {
      try {
        await supabaseDb.createJob({
          id: jobId,
          video_url: data.videoUrl,
          youtube_url: data.videoUrl,
        num_clips: data.numClips || 3,
        status: 'queued',
        environment: workerEnv,
        progress: 0,
        user_id: data.userId,
        payload: {
          intent: data.intent || 'viral',
          avoidSimilarClips: data.avoidSimilarClips || 'balanced',
          generation_mode: data.generationMode || 'draft',
          aspectRatio: data.aspectRatio || '9:16',
          framingMode: data.framingMode || (data.aspectRatio === '16:9' || data.aspectRatio === '1920-1080' ? 'widescreen' : 'smart_crop'),
          caption_style: data.caption_style || data.captionPreset || 'submagic',
          captionPreset: data.captionPreset || data.caption_style || 'submagic',
        },
        created_at: now,
        updated_at: now,
      });
      console.log(`[QueueService]: Job ${jobId} queued in Supabase worker queue`);
    } catch (sbErr: any) {
      console.warn(`[QueueService]: Supabase queue insertion failed (non-fatal, local/Firestore queue active): ${sbErr.message}`);
      
      // If neither Firestore nor Supabase succeeded, then fail
      if (!firestoreCreated) {
        throw new Error(`Failed to queue job in processing engine: ${sbErr.message}`);
      }
    }
    } else if (!firestoreCreated) {
      throw new Error('Failed to queue job in Firestore (DB_PROVIDER=firebase)');
    }

    return jobId;
  }

  async updateJobStatus(jobId: string, statusUpdate: any) {
    const errors: string[] = [];

    // Update Firestore
    try {
      await firebaseDb.updateJob(jobId, {
        ...statusUpdate,
        status: statusUpdate.status,
        progress: statusUpdate.progress,
        stage: statusUpdate.stage,
        updatedAt: new Date().toISOString(),
      });
    } catch (fbErr: any) {
      console.warn(`[QueueService]: Firestore update failed: ${fbErr.message}`);
      errors.push(`Firestore: ${fbErr.message}`);
    }

    // Mirror to Supabase
    try {
      await supabaseDb.updateJob(jobId, statusUpdate);
    } catch (sbErr: any) {
      console.warn(`[QueueService]: Supabase update failed: ${sbErr.message}`);
      errors.push(`Supabase: ${sbErr.message}`);
    }

    if (errors.length === 2) {
      console.error(`[QueueService]: Critical: both Firestore and Supabase failed to update job ${jobId}`);
    }
  }

  async getJobStatus(jobId: string) {
    // 1. Check local queue / Firestore first (instant <1ms response for real-time progress updates)
    try {
      const firestoreJob = await firebaseDb.getJob(jobId);
      if (firestoreJob) {
        const clips = await firebaseDb.getClipsForJob(jobId);
        return hydrateJobStatusFromDb({
          ...firestoreJob,
          clips: clips || (firestoreJob as any).clips || [],
        } as any);
      }
    } catch (fbErr: any) {
      console.warn(`[QueueService]: Firestore getJob failed: ${fbErr.message}`);
    }

    // 2. Fall back to Supabase with short timeout so client polling never hangs
    try {
      const dbJob = await Promise.race([
        supabaseDb.getJobWithClips(jobId),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('SUPABASE_TIMEOUT')), 1200))
      ]);
      if (dbJob) return hydrateJobStatusFromDb(dbJob);
    } catch (sbErr: any) {
      console.warn(`[QueueService]: Supabase getJobWithClips failed: ${sbErr.message}`);
    }

    return null;
  }
}

export const queueService = new QueueService();
