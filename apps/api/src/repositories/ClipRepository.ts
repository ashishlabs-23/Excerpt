import pLimit from 'p-limit';
import { DatabaseService, supabase } from '../services/supabaseService';
import { firebaseDb } from '../services/firebaseService';

export class ClipRepository {
  /**
   * Returns canonical, deduplicated, user-scoped clip records across
   * local queue, Firestore jobs, and Supabase clips without letting
   * one store shadow another.
   */
  public static async listClipsForUser(
    userId: string,
    isClipExpired: (clip: any) => boolean
  ): Promise<any[]> {
    const allClips: any[] = [];
    const seenClipIds = new Set<string>();

    const userJobs = await firebaseDb.listJobsForUser(userId, 50);
    const userJobIds = new Set(userJobs.map((j: any) => j.id));

    // 1. Local queue (user-scoped)
    try {
      const queue = firebaseDb.readQueue();
      if (queue.clips) {
        for (const [id, c] of Object.entries(queue.clips)) {
          const clip: any = c;
          const clipOwner = clip.userId || clip.user_id;
          const clipJobId = clip.jobId || clip.job_id;
          if (clipOwner && clipOwner !== userId) continue;
          if (!clipOwner && clipJobId && !userJobIds.has(clipJobId)) continue;
          const videoUrl = clip.videoUrl || clip.video_url || clip.storage_path;
          if (!videoUrl || videoUrl.includes('storage.local') || id.startsWith('clip_dup_') || id.includes('test')) {
            continue;
          }
          if (!seenClipIds.has(id)) {
            seenClipIds.add(id);
            allClips.push({
              ...clip,
              id: clip.id || id,
              job_id: clipJobId,
              video_url: videoUrl,
              created_at: clip.createdAt || clip.created_at,
            });
          }
        }
      }
    } catch {}

    // 2. Firestore jobs & Supabase clips in parallel
    const jobClipLimit = pLimit(8);
    const db = new DatabaseService();

    const [jobClipsBuckets, supaClipsResult] = await Promise.all([
      Promise.all(
        userJobs.map((j: any) =>
          jobClipLimit(async () => {
            const clips = await firebaseDb.getClipsForJob(j.id).catch(() => []);
            return { jobRecord: j, clips: Array.isArray(clips) ? clips : [] };
          })
        )
      ),
      (async () => {
        try {
          const dbClips = await db.getRecentClips(userId);
          if (Array.isArray(dbClips) && dbClips.length > 0) return dbClips;
          const { data } = await supabase()
            .from('clips')
            .select('*')
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(50);
          return Array.isArray(data) ? data : [];
        } catch {
          return [];
        }
      })(),
    ]);

    for (const { jobRecord, clips } of jobClipsBuckets) {
      for (const c of clips) {
        const clipRecord: any = c;
        if (clipRecord?.id && !seenClipIds.has(clipRecord.id)) {
          seenClipIds.add(clipRecord.id);
          allClips.push({
            ...clipRecord,
            job_id: clipRecord.jobId || clipRecord.job_id,
            video_url: clipRecord.videoUrl || clipRecord.video_url,
            created_at: clipRecord.createdAt || clipRecord.created_at,
          });
        }
      }
      const jobClipsList = Array.isArray(jobRecord.result) && jobRecord.result.length > 0
        ? jobRecord.result
        : (Array.isArray(jobRecord.clips) ? jobRecord.clips : []);
      for (const c of jobClipsList) {
        if (c?.id && !seenClipIds.has(c.id)) {
          seenClipIds.add(c.id);
          allClips.push(c);
        }
      }
    }

    for (const c of supaClipsResult) {
      if (c?.id && !seenClipIds.has(c.id)) {
        seenClipIds.add(c.id);
        allClips.push(c);
      }
    }

    return allClips.filter(c => !isClipExpired(c));
  }
}
