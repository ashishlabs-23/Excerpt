import * as admin from 'firebase-admin';
import path from 'path';
import fs from 'fs';

let isInitialized = false;
let hasRealCredentials = false;
const FIRESTORE_TIMEOUT_MS = 2000;

async function withFirestoreTimeout<T>(promise: Promise<T>, label: string, timeoutMs = FIRESTORE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Firestore ${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function initFirebaseAdmin(): typeof admin {
  if (isInitialized || admin.apps.length > 0) {
    return admin;
  }

  // 1. Check for service account JSON file
  const serviceAccountPaths = [
    path.join(__dirname, '..', '..', 'firebase-service-account.json'),
    path.join(process.cwd(), 'firebase-service-account.json'),
    path.join(process.cwd(), 'apps', 'api', 'firebase-service-account.json'),
  ];

  const serviceAccountPath = serviceAccountPaths.find(p => fs.existsSync(p));
  if (serviceAccountPath) {
    try {
      const saContent = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
      admin.initializeApp({
        credential: admin.credential.cert(saContent),
        projectId: saContent.project_id || 'excerpt-d0ab8',
      });
      isInitialized = true;
      hasRealCredentials = true;
      console.log(`[Firebase Admin]: Initialized with service account from ${serviceAccountPath}`);
      return admin;
    } catch (err: any) {
      console.warn(`[Firebase Admin]: Failed to parse service account JSON from ${serviceAccountPath}:`, err.message);
    }
  }

  // 2. Check for environment variables
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'excerpt-d0ab8';
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (clientEmail && privateKey) {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId,
        clientEmail,
        privateKey,
      }),
      projectId,
    });
    hasRealCredentials = true;
  } else {
    // Graceful fallback for local development & mock environments
    admin.initializeApp({
      projectId,
    });
    hasRealCredentials = false;
  }

  isInitialized = true;
  return admin;
}

export function isFirebaseConfiguredWithCredentials(): boolean {
  initFirebaseAdmin();
  return hasRealCredentials;
}

export function getFirestoreDb(): admin.firestore.Firestore {
  initFirebaseAdmin();
  return admin.firestore();
}

export function getFirebaseAuthAdmin(): admin.auth.Auth {
  initFirebaseAdmin();
  return admin.auth();
}

export interface FirestoreJobRecord {
  id: string;
  userId: string;
  videoUrl?: string;
  status: string;
  progress?: number;
  stage?: string;
  error?: string | null;
  requestedClips?: number;
  acceptedCandidates?: number;
  finalVideoUrl?: string;
  renderJobs?: any[];
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface FirestoreClipRecord {
  id: string;
  jobId: string;
  userId: string;
  rank: number;
  videoUrl: string;
  thumbnailUrl?: string;
  durationMs: number;
  startMs: number;
  endMs: number;
  score: number;
  title?: string;
  summary?: string;
  aspectRatio?: string;
  createdAt: string;
}

export class FirebaseDatabaseService {
  private inMemoryJobs = new Map<string, any>();
  private inMemoryClips = new Map<string, any>();
  public inFlightClaims = new Set<string>();

  private get db(): admin.firestore.Firestore {
    return getFirestoreDb();
  }

  private getQueueFilePath(): string {
    if (process.env.ACTIVE_QUEUE_PATH) {
      return process.env.ACTIVE_QUEUE_PATH;
    }
    const tempDirCandidates = [
      process.env.EXCERPT_TEMP_DIR,
      path.resolve(process.cwd(), 'temp'),
      path.resolve(process.cwd(), '../../temp'),
      path.resolve(__dirname, '../../../temp'),
      path.resolve(__dirname, '../../../../temp'),
      path.resolve(__dirname, '../../../../../temp'),
    ].filter(Boolean) as string[];

    // Priority 1: An existing candidate directory that already contains active_queue.json
    const existingQueueDir = tempDirCandidates.find(c => fs.existsSync(path.join(c, 'active_queue.json')));
    const baseTempDir = existingQueueDir
      || tempDirCandidates.find(c => fs.existsSync(path.join(c, '../package.json')) && fs.existsSync(c))
      || tempDirCandidates.find(c => fs.existsSync(c))
      || path.resolve(process.cwd(), 'temp');

    if (!fs.existsSync(baseTempDir)) {
      try { fs.mkdirSync(baseTempDir, { recursive: true }); } catch {}
    }

    // In automated Jest test runs, isolate the queue file so test suites do not mutate or wipe the live queue
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) {
      const workerId = process.env.JEST_WORKER_ID || '0';
      return path.join(baseTempDir, `test_queue_${workerId}.json`);
    }

    return path.join(baseTempDir, 'active_queue.json');
  }

  readQueue(): { jobs: Record<string, any>; clips: Record<string, any>; render_jobs: any[] } {
    try {
      const p = this.getQueueFilePath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const renderJobsList = Array.isArray(parsed.render_jobs)
          ? parsed.render_jobs
          : typeof parsed.render_jobs === 'object' && parsed.render_jobs !== null
          ? Object.values(parsed.render_jobs)
          : [];
        return {
          jobs: parsed.jobs || {},
          clips: parsed.clips || {},
          render_jobs: renderJobsList,
        };
      }
    } catch {}
    return { jobs: {}, clips: {}, render_jobs: [] };
  }

  writeQueue(data: { jobs: Record<string, any>; clips: Record<string, any>; render_jobs: any[] }): void {
    try {
      const p = this.getQueueFilePath();
      const tmp = `${p}.${Date.now()}.${Math.random().toString(36).substring(2, 7)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      try {
        fs.renameSync(tmp, p);
      } catch {
        fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
        try { fs.unlinkSync(tmp); } catch {}
      }
    } catch {}
  }

  async createJob(job: Partial<FirestoreJobRecord> & { id: string; userId: string }): Promise<FirestoreJobRecord> {
    const now = new Date().toISOString();
    const fullJob: Record<string, any> = {
      status: 'queued',
      progress: 0,
      createdAt: now,
      updatedAt: now,
      ...job,
    };

    const cleanJob: Record<string, any> = {};
    for (const [k, v] of Object.entries(fullJob)) {
      if (v !== undefined) cleanJob[k] = v;
    }

    this.inMemoryJobs.set(job.id, cleanJob);
    const queue = this.readQueue();
    queue.jobs[job.id] = cleanJob;
    this.writeQueue(queue);

    if (isFirebaseConfiguredWithCredentials()) {
      try {
        await withFirestoreTimeout(
          this.db.collection('jobs').doc(job.id).set(cleanJob, { merge: true }),
          `createJob(${job.id})`
        );
      } catch {}
    }

    return cleanJob as FirestoreJobRecord;
  }

  async updateJob(jobId: string, updates: Partial<FirestoreJobRecord>): Promise<void> {
    const now = new Date().toISOString();
    const cleanUpdates: Record<string, any> = { updatedAt: now };
    for (const [k, v] of Object.entries(updates)) {
      if (v !== undefined) cleanUpdates[k] = v;
    }

    const current = this.inMemoryJobs.get(jobId) || {};
    const updated = { ...current, ...cleanUpdates };
    this.inMemoryJobs.set(jobId, updated);

    const queue = this.readQueue();
    if (queue.jobs[jobId]) {
      queue.jobs[jobId] = { ...queue.jobs[jobId], ...cleanUpdates };
      this.writeQueue(queue);
    }

    if (updates.status && ['completed', 'failed', 'dead_letter', 'cancelled', 'queued'].includes(updates.status)) {
      this.inFlightClaims.delete(jobId);
    }

    if (isFirebaseConfiguredWithCredentials()) {
      try {
        await withFirestoreTimeout(
          this.db.collection('jobs').doc(jobId).set(cleanUpdates, { merge: true }),
          `updateJob(${jobId})`
        );
      } catch {}
    }
  }

  releaseJobClaim(jobId: string): void {
    this.inFlightClaims.delete(jobId);
  }

  async getJob(jobId: string): Promise<FirestoreJobRecord | null> {
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const doc = await withFirestoreTimeout(
          this.db.collection('jobs').doc(jobId).get(),
          `getJob(${jobId})`
        );
        if (doc.exists) return { id: doc.id, ...doc.data() } as FirestoreJobRecord;
      } catch {}
    }

    const queue = this.readQueue();
    if (queue.jobs[jobId]) return queue.jobs[jobId] as FirestoreJobRecord;

    return (this.inMemoryJobs.get(jobId) as FirestoreJobRecord) || null;
  }

  async listJobsForUser(userId: string, limitCount = 50): Promise<FirestoreJobRecord[]> {
    let firestoreJobs: any[] = [];
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const snapshot = await withFirestoreTimeout(
          this.db.collection('jobs')
            .where('userId', '==', userId)
            .orderBy('createdAt', 'desc')
            .limit(limitCount)
            .get(),
          `listJobsForUser(${userId})`
        );

        if (snapshot && !snapshot.empty) {
          firestoreJobs = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } catch {}
    }

    const queue = this.readQueue();
    const mergedMap = new Map<string, any>();
    for (const j of firestoreJobs) {
      if (j && j.id) mergedMap.set(j.id, j);
    }
    for (const [id, j] of this.inMemoryJobs.entries()) {
      if (j) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...j, id: j.id || id });
      }
    }
    for (const [id, j] of Object.entries(queue.jobs || {})) {
      if (j) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...j, id: (j as any).id || id });
      }
    }

    const isDev = process.env.NODE_ENV !== 'production' || userId === '00000000-0000-0000-0000-000000000000';

    const jobs = Array.from(mergedMap.values())
      .map((j: any) => ({
        ...j,
        userId: j.userId || j.user_id,
        createdAt: j.createdAt || j.created_at,
        updatedAt: j.updatedAt || j.updated_at,
      }))
      .filter((j: any) => {
        if (!userId) return true;
        const owner = j.userId || j.user_id;
        if (isDev) {
          return !owner || owner === userId || owner === '00000000-0000-0000-0000-000000000000';
        }
        return owner === userId;
      })
      .sort((a: any, b: any) =>
        new Date(b.createdAt || b.created_at || b.updatedAt || b.updated_at || 0).getTime() -
        new Date(a.createdAt || a.created_at || a.updatedAt || a.updated_at || 0).getTime()
      )
      .slice(0, limitCount);

    return jobs as FirestoreJobRecord[];
  }

  async listAllJobs(limitCount = 500): Promise<any[]> {
    let firestoreJobs: any[] = [];
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const snapshot = await withFirestoreTimeout(
          this.db.collection('jobs')
            .orderBy('createdAt', 'desc')
            .limit(limitCount)
            .get(),
          'listAllJobs'
        );

        if (snapshot && !snapshot.empty) {
          firestoreJobs = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } catch {}
    }

    const queue = this.readQueue();
    const mergedMap = new Map<string, any>();
    for (const j of firestoreJobs) {
      if (j && j.id) mergedMap.set(j.id, j);
    }
    for (const [id, j] of this.inMemoryJobs.entries()) {
      if (j) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...j, id: j.id || id });
      }
    }
    for (const [id, j] of Object.entries(queue.jobs || {})) {
      if (j) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...j, id: (j as any).id || id });
      }
    }

    return Array.from(mergedMap.values())
      .sort((a: any, b: any) =>
        new Date(b.createdAt || b.created_at || b.updatedAt || b.updated_at || 0).getTime() -
        new Date(a.createdAt || a.created_at || a.updatedAt || a.updated_at || 0).getTime()
      )
      .slice(0, limitCount);
  }

  async saveClips(clips: FirestoreClipRecord[]): Promise<void> {
    const queue = this.readQueue();
    for (const clip of clips) {
      this.inMemoryClips.set(clip.id, clip);
      queue.clips[clip.id] = clip;
    }
    this.writeQueue(queue);

    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const batch = this.db.batch();
        for (const clip of clips) {
          const ref = this.db.collection('clips').doc(clip.id);
          batch.set(ref, clip, { merge: true });
        }
        await withFirestoreTimeout(batch.commit(), 'saveClips');
      } catch {}
    }
  }

  async listAllClips(limitCount = 50): Promise<FirestoreClipRecord[]> {
    const queue = this.readQueue();
    const allClips = { ...Object.fromEntries(this.inMemoryClips), ...queue.clips };
    return Object.values(allClips)
      .filter((c: any) => c && (c.status === 'uploaded' || Boolean(c.video_url || c.video_file || c.storage_path)))
      .sort((a: any, b: any) => new Date(b.created_at || b.createdAt || 0).getTime() - new Date(a.created_at || a.createdAt || 0).getTime())
      .slice(0, limitCount) as FirestoreClipRecord[];
  }

  async listAllClipRecords(limitCount = 500): Promise<any[]> {
    let firestoreClips: any[] = [];
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const snapshot = await withFirestoreTimeout(
          this.db.collection('clips')
            .limit(limitCount)
            .get(),
          'listAllClipRecords'
        );

        if (snapshot && !snapshot.empty) {
          firestoreClips = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } catch {}
    }

    const queue = this.readQueue();
    const mergedMap = new Map<string, any>();
    for (const c of firestoreClips) {
      if (c && c.id) mergedMap.set(c.id, c);
    }
    for (const [id, c] of this.inMemoryClips.entries()) {
      if (c) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...c, id: c.id || id });
      }
    }
    for (const [id, c] of Object.entries(queue.clips || {})) {
      if (c) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...c, id: (c as any).id || id });
      }
    }

    return Array.from(mergedMap.values())
      .sort((a: any, b: any) =>
        new Date(b.createdAt || b.created_at || b.updatedAt || b.updated_at || 0).getTime() -
        new Date(a.createdAt || a.created_at || a.updatedAt || a.updated_at || 0).getTime()
      )
      .slice(0, limitCount);
  }

  async getClipsForJob(jobId: string): Promise<FirestoreClipRecord[]> {
    const queue = this.readQueue();
    const allQueueClips = { ...Object.fromEntries(this.inMemoryClips), ...queue.clips };

    let firestoreClips: FirestoreClipRecord[] = [];
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const snapshot = await withFirestoreTimeout(
          this.db.collection('clips')
            .where('jobId', '==', jobId)
            .orderBy('rank', 'asc')
            .get(),
          `getClipsForJob(${jobId})`
        );

        if (snapshot && !snapshot.empty) {
          firestoreClips = snapshot.docs.map(d => d.data() as FirestoreClipRecord);
        }
      } catch {}
    }

    const mergedMap = new Map<string, any>();
    for (const c of firestoreClips) {
      mergedMap.set(c.id, c);
    }
    for (const [id, c] of Object.entries(allQueueClips)) {
      const clip: any = c;
      if (clip.jobId === jobId || clip.job_id === jobId) {
        const existing = mergedMap.get(id) || {};
        mergedMap.set(id, { ...existing, ...clip });
      }
    }

    const clips = Array.from(mergedMap.values())
      .filter((c: any) => c.jobId === jobId || c.job_id === jobId)
      .sort((a: any, b: any) => (a.rank || 0) - (b.rank || 0));

    return clips as FirestoreClipRecord[];
  }

  async getClip(clipId: string): Promise<FirestoreClipRecord | null> {
    const queue = this.readQueue();
    const queueClip = (this.inMemoryClips.get(clipId) || queue.clips[clipId]) as FirestoreClipRecord | undefined;

    // Fast path: If available locally, return immediately for sub-millisecond response
    if (queueClip) {
      return queueClip;
    }

    let firestoreClip: FirestoreClipRecord | null = null;
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const doc = await withFirestoreTimeout(
          this.db.collection('clips').doc(clipId).get(),
          `getClip(${clipId})`
        );
        if (doc.exists) firestoreClip = doc.data() as FirestoreClipRecord;
      } catch {}
    }

    return firestoreClip || null;
  }

  async getNextQueuedJob(): Promise<FirestoreJobRecord | null> {
    if (isFirebaseConfiguredWithCredentials()) {
      try {
        const snapshot = await withFirestoreTimeout(
          this.db.collection('jobs')
            .where('status', '==', 'queued')
            .orderBy('createdAt', 'asc')
            .limit(1)
            .get(),
          'getNextQueuedJob'
        );

        if (snapshot && !snapshot.empty) {
          const doc = snapshot.docs[0];
          const job = doc.data() as FirestoreJobRecord;
          await this.updateJob(doc.id, { status: 'processing' });
          return { ...job, id: doc.id, status: 'processing' };
        }
      } catch {}
    }

    const queue = this.readQueue();
    // 1. Pick up actively queued job
    for (const [id, job] of Object.entries(queue.jobs)) {
      if (job.status === 'queued' && !this.inFlightClaims.has(id)) {
        this.inFlightClaims.add(id);
        const updated = { 
          ...job, 
          id, 
          status: 'processing', 
          updatedAt: new Date().toISOString(),
          heartbeat_at: new Date().toISOString() 
        };
        queue.jobs[id] = updated;
        this.writeQueue(queue);
        this.inMemoryJobs.set(id, updated);
        return updated as FirestoreJobRecord;
      }
    }

    // 2. Auto-reclaim orphaned in-progress jobs that were interrupted by a server restart/crash
    const nonTerminalStatuses = ['processing', 'cutting', 'captioning', 'transcribing', 'detecting_clips', 'recovering'];
    const now = Date.now();
    for (const [id, job] of Object.entries(queue.jobs)) {
      if (nonTerminalStatuses.includes(job.status) && !this.inFlightClaims.has(id)) {
        const lastUpdated = new Date(job.heartbeat_at || job.updatedAt || job.createdAt || 0).getTime();
        // If inactive for > 60 seconds, reclaim it back into the worker
        if (now - lastUpdated > 60000) {
          console.log(`[LocalQueue]: Reclaiming orphaned job ${id} (last state was ${job.status}, updated ${Math.round((now - lastUpdated)/1000)}s ago)`);
          this.inFlightClaims.add(id);
          const updated = { 
            ...job, 
            id, 
            status: 'processing', 
            updatedAt: new Date().toISOString(),
            heartbeat_at: new Date().toISOString() 
          };
          queue.jobs[id] = updated;
          this.writeQueue(queue);
          this.inMemoryJobs.set(id, updated);
          return updated as FirestoreJobRecord;
        }
      }
    }

    return null;
  }

  reclaimOrphanedJobs(staleThresholdMs = 60000): string[] {
    const queue = this.readQueue();
    const staleTime = Date.now() - staleThresholdMs;
    const nonTerminalStatuses = ['processing', 'cutting', 'captioning', 'transcribing', 'detecting_clips', 'recovering'];
    const reclaimed: string[] = [];

    for (const [id, job] of Object.entries(queue.jobs)) {
      const updatedAt = new Date(job.heartbeat_at || job.updatedAt || job.createdAt || 0).getTime();
      if (nonTerminalStatuses.includes(job.status) && updatedAt < staleTime) {
        job.status = 'queued';
        job.updatedAt = new Date().toISOString();
        reclaimed.push(id);
      }
    }

    if (reclaimed.length > 0) {
      this.writeQueue(queue);
    }
    return reclaimed;
  }

  clearAllJobs(): void {
    this.inMemoryJobs.clear();
    this.inMemoryClips.clear();
    const emptyQueue = { jobs: {}, clips: {}, render_jobs: [] };
    this.writeQueue(emptyQueue);
  }

  clearUserJobs(userId: string): void {
    for (const [id, job] of this.inMemoryJobs.entries()) {
      if (job.userId === userId || (job as any).user_id === userId) {
        this.inMemoryJobs.delete(id);
      }
    }
    const queue = this.readQueue();
    for (const [id, job] of Object.entries(queue.jobs)) {
      if (job.userId === userId || (job as any).user_id === userId) {
        delete queue.jobs[id];
      }
    }
    this.writeQueue(queue);
  }

  async registerUserDevice(userId: string, fcmToken: string, platform = 'web'): Promise<void> {
    await this.db.collection('users').doc(userId).set({
      fcmToken,
      platform,
      lastActiveAt: new Date().toISOString(),
    }, { merge: true });
  }

  async sendJobCompletionNotification(userId: string, jobTitle: string, clipCount: number, jobId: string): Promise<void> {
    try {
      const userDoc = await this.db.collection('users').doc(userId).get();
      const fcmToken = userDoc.data()?.fcmToken;
      if (!fcmToken) return;

      const admin = initFirebaseAdmin();
      await admin.messaging().send({
        token: fcmToken,
        notification: {
          title: '🎬 Excerpt: Clips Ready!',
          body: `Generated ${clipCount} viral clips for "${jobTitle || 'Your Video'}".`,
        },
        data: {
          jobId,
          url: `/dashboard?jobId=${jobId}`,
        },
        webpush: {
          fcmOptions: {
            link: `/dashboard?jobId=${jobId}`,
          },
        },
      });
      console.log(`[FCM]: Push notification sent to user ${userId} for job ${jobId}`);
    } catch (err: any) {
      console.warn(`[FCM]: Failed to send notification to user ${userId}:`, err.message);
    }
  }

  async recordCost(userId: string, costData: { jobId: string; stage: string; estimatedCostUsd: number; provider: string }): Promise<void> {
    const now = new Date().toISOString();
    await this.db.collection('cost_ledgers').add({
      userId,
      ...costData,
      createdAt: now,
    });
  }

  createRenderJob(renderJobData: any): any {
    const queue = this.readQueue();
    if (!Array.isArray(queue.render_jobs)) queue.render_jobs = [];
    const jobWithTimestamp = {
      ...renderJobData,
      id: renderJobData.id || crypto.randomUUID(),
      status: renderJobData.status || 'queued',
      created_at: renderJobData.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    queue.render_jobs.push(jobWithTimestamp);
    this.writeQueue(queue);
    return jobWithTimestamp;
  }

  claimRenderJob(workerId: string): any | null {
    const queue = this.readQueue();
    if (!Array.isArray(queue.render_jobs) || queue.render_jobs.length === 0) return null;
    const now = Date.now();

    // Only claim render jobs belonging to currently active jobs
    const activeJobIds = new Set(
      Object.values(queue.jobs)
        .filter((j: any) => ['rendering', 'processing', 'queued', 'waiting_render'].includes(j.status))
        .map((j: any) => j.id)
    );

    const queuedIdx = queue.render_jobs.findIndex((rj: any) => {
      if (activeJobIds.size > 0 && !activeJobIds.has(rj.job_id)) return false;
      if (rj.status === 'pending' || rj.status === 'queued' || rj.status === 'retrying') return true;
      if (rj.status === 'rendering' || rj.status === 'uploading') {
        const lockedAt = new Date(rj.locked_at || rj.updated_at || 0).getTime();
        return (now - lockedAt) > 180000; // 3 minute lock expiry
      }
      return false;
    });
    if (queuedIdx !== -1) {
      const renderJob = queue.render_jobs[queuedIdx];
      if (!renderJob.id) renderJob.id = crypto.randomUUID();
      renderJob.attempt_count = (Number(renderJob.attempt_count) || 0) + 1;
      renderJob.status = 'rendering';
      renderJob.worker_id = workerId;
      renderJob.locked_at = new Date().toISOString();
      renderJob.updated_at = new Date().toISOString();
      this.writeQueue(queue);
      return renderJob;
    }
    return null;
  }

  updateRenderJob(id: string, updates: any): void {
    const queue = this.readQueue();
    if (!Array.isArray(queue.render_jobs)) return;
    const idx = queue.render_jobs.findIndex((rj: any) => (id && rj.id === id) || (updates.clip_id && rj.clip_id === updates.clip_id) || (updates.clipId && rj.clip_id === updates.clipId));
    if (idx !== -1) {
      queue.render_jobs[idx] = {
        ...queue.render_jobs[idx],
        ...updates,
        updated_at: new Date().toISOString(),
      };
      this.writeQueue(queue);
    }
  }

  getRenderJobsForJob(jobId: string): any[] {
    const queue = this.readQueue();
    if (!Array.isArray(queue.render_jobs)) return [];
    return queue.render_jobs.filter((rj: any) => rj.job_id === jobId || rj.jobId === jobId);
  }

  updateClipStatus(clipId: string, status: string): void {
    const queue = this.readQueue();
    if (queue.clips && queue.clips[clipId]) {
      queue.clips[clipId].status = status;
      queue.clips[clipId].updated_at = new Date().toISOString();
      this.writeQueue(queue);
    }
    const memClip = this.inMemoryClips.get(clipId);
    if (memClip) {
      memClip.status = status;
      memClip.updated_at = new Date().toISOString();
    }
  }
}

export const firebaseDb = new FirebaseDatabaseService();
