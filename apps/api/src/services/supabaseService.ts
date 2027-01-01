import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { StorageService } from './storageService';
import { firebaseDb } from './firebaseService';
import os from 'os';
import crypto from 'crypto';



/**
 * Lightweight 60s Circuit Breaker & Disabled Guard for Supabase.
 * Prevents stalled/quota-restricted Supabase calls from hanging API routes.
 */
const SUPABASE_CIRCUIT_COOLDOWN_MS = 60_000;
let supabaseCircuitOpenUntil = 0;

export function isSupabaseDisabled(): boolean {
  return process.env.DB_PROVIDER === 'firebase' || !process.env.SUPABASE_URL;
}

export function isSupabaseCircuitOpen(): boolean {
  return Date.now() < supabaseCircuitOpenUntil;
}

export function tripSupabaseCircuit(reason?: string): void {
  const wasOpen = isSupabaseCircuitOpen();
  supabaseCircuitOpenUntil = Date.now() + SUPABASE_CIRCUIT_COOLDOWN_MS;
  if (!wasOpen) {
    console.warn(`[Supabase Circuit]: Opened for 60s (${reason || 'request failure'}) — fast-failing to Firebase/local fallback.`);
  }
}

export function resetSupabaseCircuit(): void {
  supabaseCircuitOpenUntil = 0;
}

/**
 * Lazy Supabase client — initializes on first use, 
 * so dotenv has time to load the environment variables.
 */
let _supabase: SupabaseClient | null = null;
let _lastSupabaseUrl: string | null = null;
let _lastSupabaseKey: string | null = null;

function getSupabase(): SupabaseClient {
  const rawUrl = process.env.SUPABASE_URL || '';
  const rawKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
  const disabled = isSupabaseDisabled();
  const effectiveUrl = rawUrl || (disabled ? 'http://127.0.0.1:54321' : '');
  const effectiveKey = rawKey || (disabled ? 'disabled-key' : '');

  if (!_supabase || _lastSupabaseUrl !== effectiveUrl || _lastSupabaseKey !== effectiveKey) {
    if (!disabled && (!rawUrl || !rawKey)) {
      console.error('[Supabase]: Missing SUPABASE_URL or a Supabase API key');
    } else if (!disabled && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      console.warn('[Supabase]: Using SUPABASE_ANON_KEY on the server. Purge and admin writes may be limited by RLS.');
    }

    // Resilient Fetch with 2500ms interactive timeout, 120s storage timeout, and 60s circuit breaker
    const resilientFetch = async (input: any, init?: any): Promise<Response> => {
      if (isSupabaseDisabled() || isSupabaseCircuitOpen()) {
        throw new Error('SUPABASE_SKIPPED_FAST_FAIL');
      }

      const urlStr = typeof input === 'string'
        ? input
        : (input instanceof URL ? input.toString() : (input?.url || ''));
      const isStorage = urlStr.includes('/storage/v1/');
      const isDev = process.env.NODE_ENV !== 'production' || process.env.DISABLE_OWNERSHIP_CHECKS === 'true';
      const maxRetries = isStorage ? (isDev ? 1 : 5) : 1;
      const timeoutMs = isStorage ? 120000 : 2500;

      let attempt = 0;
      while (attempt < maxRetries) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        if (typeof timeoutId.unref === 'function') timeoutId.unref();
        try {
          const res = await fetch(input, { ...init, signal: controller.signal });
          clearTimeout(timeoutId);
          if (!isStorage && (res.status === 402 || res.status === 403 || (res.status >= 500 && res.status <= 599))) {
            tripSupabaseCircuit(`HTTP ${res.status}`);
            throw new Error(`HTTP status ${res.status}`);
          }
          if (isStorage && res.status >= 500 && res.status <= 599) {
            throw new Error(`HTTP status ${res.status}`);
          }
          return res;
        } catch (e: any) {
          clearTimeout(timeoutId);
          if (!isStorage && e?.message !== 'SUPABASE_SKIPPED_FAST_FAIL') {
            tripSupabaseCircuit(e?.name === 'AbortError' ? `Timeout (${timeoutMs}ms)` : (e?.message || 'Network error'));
          }
          attempt++;
          if (!isStorage || isDev || attempt >= maxRetries) throw e;
          const backoffMs = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
          console.warn(`[Supabase Fetch]: Transient error (${e.message || 'Timeout'}). Retrying in ${backoffMs}ms... (Attempt ${attempt}/${maxRetries})`);
          await new Promise(r => setTimeout(r, backoffMs));
        }
      }
      throw new Error('Supabase resilient fetch failed');
    };

    _supabase = createClient(effectiveUrl, effectiveKey, {
      global: {
        fetch: resilientFetch
      }
    });
    _lastSupabaseUrl = effectiveUrl;
    _lastSupabaseKey = effectiveKey;
  }
  return _supabase;
}

export { getSupabase as supabase };

export class DatabaseService {
  private static readonly workerInstanceId = `${os.hostname() || 'worker'}-${crypto.randomUUID()}`;
  private static legacyQueueWarningShown = false;

  private get db() {
    return getSupabase();
  }

  getSupabase() {
    return this.db;
  }

  async startupReclaim(): Promise<string[]> {
    return [];
  }

  async createJob(jobData: any) {
    if (isSupabaseDisabled() || isSupabaseCircuitOpen()) {
      const id = jobData.id || crypto.randomUUID();
      const now = new Date().toISOString();
      const record = { ...jobData, id, created_at: jobData.created_at || now, updated_at: now };
      const queue = firebaseDb.readQueue();
      queue.jobs = queue.jobs || {};
      queue.jobs[id] = record;
      firebaseDb.writeQueue(queue);
      return record;
    }
    const { data, error } = await this.db
      .from('jobs')
      .insert(jobData)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async updateJob(jobId: string, updates: any) {
    if (updates.status && !isSupabaseDisabled() && !isSupabaseCircuitOpen()) {
      this.logJobEvent(jobId, `STATUS_${updates.status.toUpperCase()}`, updates).catch(() => {});
    }

    // 1. Mirror to local queue
    try {
      const queue = firebaseDb.readQueue();
      queue.jobs = queue.jobs || {};
      queue.jobs[jobId] = { ...(queue.jobs[jobId] || { id: jobId }), ...updates, updated_at: new Date().toISOString() };
      firebaseDb.writeQueue(queue);
    } catch {}

    // 2. Sync updates to Firebase (in-memory + active_queue + Firestore)
    await firebaseDb.updateJob(jobId, updates).catch(() => {});

    // 3. Try Supabase
    if (!isSupabaseDisabled() && !isSupabaseCircuitOpen()) {
      try {
        const { data, error } = await this.db
          .from('jobs')
          .update({ ...updates, updated_at: new Date().toISOString() })
          .eq('id', jobId);

        if (!error) return data;
      } catch (err: any) {}
    }

    return updates;
  }

  async getJob(jobId: string) {
    // 1. Try Firebase / Local Queue
    try {
      const fbJob = await firebaseDb.getJob(jobId);
      if (fbJob) return fbJob;
    } catch {}

    // 2. Try Supabase
    try {
      const { data, error } = await this.db
        .from('jobs')
        .select('*')
        .eq('id', jobId)
        .single();
      if (!error && data) return data;
    } catch {}

    return null;
  }

  async saveClips(clips: any[]) {
    // 1. Mirror to local queue
    try {
      const queue = firebaseDb.readQueue();
      if (!queue.clips) queue.clips = {};
      for (const c of clips) {
        queue.clips[c.id] = { ...c, created_at: new Date().toISOString() };
      }
      firebaseDb.writeQueue(queue);
    } catch {}

    // 2. Try Supabase
    try {
      const now = new Date();
      const defaultExpires = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      const clipsWithTime = clips.map(c => {
        const createdAt = c.created_at || now.toISOString();
        const expiresAt = c.expires_at || new Date(new Date(createdAt).getTime() + 24 * 60 * 60 * 1000).toISOString();
        return {
          ...c,
          created_at: createdAt,
          expires_at: expiresAt,
        };
      });
      const { data, error } = await this.db
        .from('clips')
        .upsert(clipsWithTime, { onConflict: 'id' });
      if (!error) return data;
    } catch (err: any) {}

    return clips;
  }

  async getJobWithClips(jobId: string) {
    // 1. Try Firebase / Local Queue
    try {
      const fbJob = await firebaseDb.getJob(jobId);
      if (fbJob) {
        const clips = await firebaseDb.getClipsForJob(jobId);
        return {
          ...fbJob,
          clips: clips || [],
        };
      }
    } catch {}

    // 2. Try Supabase
    try {
      const { data: job, error: jobError } = await this.db
        .from('jobs')
        .select('*, clips(*)')
        .eq('id', jobId)
        .single();
      if (!jobError && job) return job;
    } catch {}

    return null;
  }

  async updateClipStatus(clipId: string, status: string) {
    // 1. Mirror to local queue
    try {
      firebaseDb.updateClipStatus(clipId, status);
    } catch {}

    // 2. Try Supabase
    try {
      const { data, error } = await this.db
        .from('clips')
        .update({ status })
        .eq('id', clipId);
      if (!error) return data;
    } catch {}

    return null;
  }

  async saveRenderMetrics(metrics: any) {
    try {
      await this.db.from('render_metrics').insert(metrics);
    } catch {}
  }

  async logProductionFailure(failure: any) {
    try {
      await this.db.from('production_failures').insert(failure);
    } catch {}
  }

  async createRenderJob(renderJobData: any) {
    // 1. Mirror to local queue
    try {
      firebaseDb.createRenderJob(renderJobData);
    } catch {}

    // 2. Try Supabase
    try {
      const { data, error } = await this.db
        .from('render_jobs')
        .insert(renderJobData)
        .select()
        .single();
      if (!error && data) return data;
    } catch {}

    return renderJobData;
  }

  async updateRenderJob(id: string, updates: any) {
    // 1. Mirror to local queue
    try {
      firebaseDb.updateRenderJob(id, updates);
    } catch {}

    // 2. Try Supabase
    try {
      const { data, error } = await this.db
        .from('render_jobs')
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (!error) return data;
    } catch {}

    return updates;
  }

  private static fanInMutex = new Map<string, Promise<any>>();

  /**
   * P4.4 Event-Driven Render Fan-In Coordination
   * Atomically checks if all expected render jobs reached terminal state
   * and transitions parent job to 'ready_for_delivery_validation'.
   * Exactly ONE concurrent caller receives { claimed: true }.
   */
  async checkAndFinalizeRenderFanIn(jobId: string): Promise<{
    status: string;
    claimed: boolean;
    terminal_count: number;
    expected_jobs: number;
  }> {
    // 1. Attempt atomic Postgres RPC execution if configured
    if (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)) {
      try {
        const { data, error } = await this.db.rpc('check_and_finalize_render_fan_in', {
          p_job_id: jobId,
        });
        if (!error && data) {
          return data as {
            status: string;
            claimed: boolean;
            terminal_count: number;
            expected_jobs: number;
          };
        }
      } catch (rpcErr: any) {
        // Fall through to resilient application-level atomic fallback
      }
    }

    // 2. Application-level fallback for local mock / Firebase / non-RPC environments
    return this.fallbackCheckAndFinalizeRenderFanIn(jobId);
  }

  private async fallbackCheckAndFinalizeRenderFanIn(jobId: string): Promise<{
    status: string;
    claimed: boolean;
    terminal_count: number;
    expected_jobs: number;
  }> {
    const prevLock = DatabaseService.fanInMutex.get(jobId) || Promise.resolve();
    let release: () => void = () => {};
    const lock = new Promise<void>(resolve => { release = resolve; });
    DatabaseService.fanInMutex.set(jobId, prevLock.then(() => lock));

    try {
      await prevLock;

      const parent = await this.getJob(jobId);
      if (!parent) {
        return { status: 'job_not_found', claimed: false, terminal_count: 0, expected_jobs: 0 };
      }

      const expectedJobs = parent.expected_render_jobs || 0;
      const parentStatus = parent.status;

      let renderJobs: any[] = [];
      try {
        renderJobs = firebaseDb.getRenderJobsForJob(jobId);
      } catch {}
      if (!renderJobs || renderJobs.length === 0) {
        try {
          const { data } = await this.db
            .from('render_jobs')
            .select('id, status')
            .eq('job_id', jobId);
          if (data) renderJobs = data;
        } catch {}
      }

      const terminalStatuses = ['completed', 'failed', 'dead_letter'];
      const terminalCount = (renderJobs || []).filter((rj: any) => terminalStatuses.includes(rj.status)).length;

      if (expectedJobs > 0 && terminalCount >= expectedJobs) {
        if (['rendering', 'waiting_render'].includes(parentStatus)) {
          await this.updateJob(jobId, {
            status: 'ready_for_delivery_validation',
            updated_at: new Date().toISOString(),
          });
          return {
            status: 'ready_for_delivery_validation',
            claimed: true,
            terminal_count: terminalCount,
            expected_jobs: expectedJobs,
          };
        }
        return {
          status: parentStatus,
          claimed: false,
          terminal_count: terminalCount,
          expected_jobs: expectedJobs,
        };
      }

      return {
        status: 'in_progress',
        claimed: false,
        terminal_count: terminalCount,
        expected_jobs: expectedJobs,
      };
    } finally {
      release();
    }
  }

  async getRenderCache(candidateHash: string) {
    try {
      const { data, error } = await this.db
        .from('render_cache')
        .select('*')
        .eq('candidate_hash', candidateHash)
        .single();
      if (!error && data) return data;
    } catch {}
    return null;
  }

  async setRenderCache(cacheEntry: { candidate_hash: string, storage_path: string, thumbnail_path?: string }) {
    try {
      await this.db
        .from('render_cache')
        .upsert(cacheEntry, { onConflict: 'candidate_hash' });
    } catch {}
  }

  async clearUserContent(userId: string) {
    console.log(`[Supabase]: 🛠️ Initiating scoped user content purge for ${userId}...`);
    
    const { data: jobs, error: jobsError } = await this.db
      .from('jobs')
      .select('id')
      .eq('user_id', userId);
    if (jobsError) throw jobsError;
    const jobIds = jobs?.map((j) => j.id) || [];

    if (jobIds.length > 0) {
      const { error: clipsError } = await this.db
        .from('clips')
        .delete()
        .in('job_id', jobIds);
      if (clipsError) console.error('[Supabase]: Clips purge error:', clipsError.message);

      try {
        await this.db.from('nexus_signals').delete().in('job_id', jobIds);
      } catch (err: any) {
        console.warn('[Supabase]: Optional nexus signals purge:', err.message);
      }
    }

    const { error: jobsDeleteError } = await this.db
      .from('jobs')
      .delete()
      .eq('user_id', userId);
    if (jobsDeleteError) throw jobsDeleteError;
    console.log(`[Supabase]: ✅ Scoped content for user ${userId} purged.`);
  }

  async clearExistingContent() {
    console.warn('[Supabase]: ⚠️ Deprecated global clearExistingContent() called. Wiping default workspace...');
    await this.clearUserContent('00000000-0000-0000-0000-000000000000');
  }

  async getRecentJobs(userId: string, limit = 50) {
    const workerEnv = process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
    let { data, error } = await this.db
      .from('jobs')
      .select('*')
      .eq('user_id', userId)
      .eq('environment', workerEnv)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error && (this.isMissingColumnError(error, 'environment') || error.message?.includes('environment'))) {
      const fallback = await this.db
        .from('jobs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit);
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;
    return data || [];
  }

  async getRecentClips(userId: string, limit = 10) {
    const devModeBypass = process.env.DISABLE_OWNERSHIP_CHECKS === 'true';
    const workerEnv = process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development');

    const nowIso = new Date().toISOString();
    const cutoff24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const expiryFilter = `expires_at.gt.${nowIso},and(expires_at.is.null,created_at.gt.${cutoff24hIso})`;

    if (devModeBypass) {
      let { data: clips, error } = await this.db
        .from('clips')
        .select('*, jobs(user_id, video_url)')
        .eq('environment', workerEnv)
        .or(expiryFilter)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error && (this.isMissingColumnError(error, 'environment') || error.message?.includes('environment'))) {
        const fallback = await this.db
          .from('clips')
          .select('*, jobs(user_id, video_url)')
          .or(expiryFilter)
          .order('created_at', { ascending: false })
          .limit(limit);
        clips = fallback.data;
        error = fallback.error;
      }
      if (error) throw error;
      return clips;
    }

    const { data: jobs, error: jobsError } = await this.db
      .from('jobs')
      .select('id')
      .eq('user_id', userId);
    if (jobsError) throw jobsError;
    const jobIds = jobs?.map((j) => j.id) || [];
    if (jobIds.length === 0) return [];

    let { data: clips, error } = await this.db
      .from('clips')
      .select('*, jobs(user_id, video_url)')
      .eq('environment', workerEnv)
      .in('job_id', jobIds)
      .or(expiryFilter)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error && (this.isMissingColumnError(error, 'environment') || error.message?.includes('environment'))) {
      const fallback = await this.db
        .from('clips')
        .select('*, jobs(user_id, video_url)')
        .in('job_id', jobIds)
        .or(expiryFilter)
        .order('created_at', { ascending: false })
        .limit(limit);
      clips = fallback.data;
      error = fallback.error;
    }
    if (error) throw error;
    return clips;
  }


  async getClip(id: string) {
    try {
      const { data: clip, error } = await this.db
        .from('clips')
        .select('*, jobs(user_id, video_url)')
        .eq('id', id)
        .single();
      if (!error && clip) return clip;
    } catch {}

    // Fallback to voiceover clips for download compatibility
    try {
      const { data: voiceoverClip, error: voError } = await this.db
        .from('voiceover_clips')
        .select('*')
        .eq('id', id)
        .single();
        
      if (!voError && voiceoverClip) {
        return {
          ...voiceoverClip,
          storage_path: voiceoverClip.video_path || voiceoverClip.audio_path,
          video_url: voiceoverClip.video_path || voiceoverClip.audio_path
        };
      }
    } catch {}

    // Fallback to Firebase/local queue
    try {
      const fbClip = await firebaseDb.getClip(id);
      if (fbClip) return fbClip;
    } catch {}

    return null;
  }

  private async getFirebaseStats(userId: string) {
    const isDevBypass = process.env.DISABLE_OWNERSHIP_CHECKS === 'true';
    const [jobs, allClips] = await Promise.all([
      isDevBypass ? firebaseDb.listAllJobs(500) : firebaseDb.listJobsForUser(userId, 500),
      firebaseDb.listAllClipRecords(500),
    ]);

    const jobList = Array.isArray(jobs) ? jobs : [];
    const clipList = Array.isArray(allClips) ? allClips : [];

    const completedJobs = jobList.filter((j: any) => j?.status === 'completed').length;
    const failedJobs = jobList.filter((j: any) => j?.status === 'failed' || j?.status === 'dead_letter').length;
    const resolvedJobs = completedJobs + failedJobs;
    const successRate = resolvedJobs > 0
      ? Math.round((completedJobs / resolvedJobs) * 100)
      : 0;

    let totalClips = 0;
    if (isDevBypass) {
      totalClips = clipList.length;
    } else {
      const jobIds = new Set(jobList.map((j: any) => j?.id).filter(Boolean));
      totalClips = clipList.filter((c: any) => {
        const clipJobId = c?.job_id || c?.jobId;
        const clipUserId = c?.user_id || c?.userId;
        return (clipJobId && jobIds.has(clipJobId)) || (clipUserId && clipUserId === userId);
      }).length;
    }

    return {
      totalJobs: jobList.length,
      totalClips,
      successRate,
    };
  }

  async getStats(userId: string) {
    if (isSupabaseDisabled() || isSupabaseCircuitOpen()) {
      return this.getFirebaseStats(userId);
    }

    const isDevBypass = process.env.DISABLE_OWNERSHIP_CHECKS === 'true';
    const envFilter = { environment: (process.env.WORKER_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development')) };
    const userFilter = isDevBypass ? envFilter : { user_id: userId, ...envFilter };

    try {
      const [
        { count: jobsCount, error: jobsCountErr },
        { data: userJobs, error: userJobsErr },
        { count: completedJobs, error: completedErr },
        { count: failedJobs, error: failedErr }
      ] = await Promise.all([
        this.db.from('jobs').select('*', { count: 'exact', head: true }).match(userFilter),
        this.db.from('jobs').select('id').match(userFilter).limit(1000),
        this.db.from('jobs').select('*', { count: 'exact', head: true }).eq('status', 'completed').match(userFilter),
        this.db.from('jobs').select('*', { count: 'exact', head: true }).in('status', ['failed', 'dead_letter']).match(userFilter)
      ]);

      if (jobsCountErr) throw jobsCountErr;
      if (userJobsErr) throw userJobsErr;
      if (completedErr) throw completedErr;
      if (failedErr) throw failedErr;

      const jobIds = userJobs?.map((j: any) => j.id) || [];

      let clipsCount = 0;
      if (isDevBypass) {
        const { count, error: clipsErr } = await this.db.from('clips').select('*', { count: 'exact', head: true }).match(envFilter);
        if (clipsErr) throw clipsErr;
        clipsCount = count || 0;
      } else if (jobIds.length > 0) {
        // Chunking if needed, but for now just use 'in'
        const { count, error: clipsErr } = await this.db.from('clips').select('*', { count: 'exact', head: true }).match(envFilter).in('job_id', jobIds.slice(0, 500));
        if (clipsErr) throw clipsErr;
        clipsCount = count || 0;
      }

      const resolvedJobs = (completedJobs || 0) + (failedJobs || 0);
      const successRate = resolvedJobs > 0
        ? Math.round(((completedJobs || 0) / resolvedJobs) * 100)
        : 0;

      return {
        totalJobs: jobsCount || 0,
        totalClips: clipsCount,
        successRate,
      };
    } catch (err: any) {
      console.warn('[SupabaseService]: getStats failed, falling back to Firebase:', err?.message || err);
      return this.getFirebaseStats(userId);
    }
  }

  private isMissingClaimRpcError(error: any) {
    const message = String(error?.message || '');
    return (
      error?.code === 'PGRST202' ||
      (/claim_next_job/i.test(message) &&
        /schema cache|Could not find the function/i.test(message))
    );
  }

  private isMissingColumnError(error: any, columnName: string) {
    const message = String(error?.message || '');
    return (
      error?.code === 'PGRST204' ||
      (message.includes(columnName) && /schema cache|Could not find/i.test(message))
    );
  }

  private async getNextQueuedJobLegacy(workerEnv: string) {
    if (isSupabaseDisabled() || isSupabaseCircuitOpen()) return null;
    let { data: candidates, error: selectError } = await this.db
      .from('jobs')
      .select('*')
      .eq('status', 'queued')
      .eq('environment', workerEnv)
      .order('created_at', { ascending: true })
      .limit(1);

    if (selectError && (this.isMissingColumnError(selectError, 'environment') || selectError.message?.includes('environment'))) {
      const fallback = await this.db
        .from('jobs')
        .select('*')
        .eq('status', 'queued')
        .order('created_at', { ascending: true })
        .limit(1);
      candidates = fallback.data;
      selectError = fallback.error;
    }

    if (selectError) {
      console.error('[Supabase]: Legacy queue select failed:', selectError.message);
      return null;
    }

    const candidate = candidates?.[0];
    if (!candidate) return null;

    const { data: claimedJob, error: updateError } = await this.db
      .from('jobs')
      .update({
        status: 'processing',
        locked_by: DatabaseService.workerInstanceId,
        worker_id: DatabaseService.workerInstanceId,
        locked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', candidate.id)
      .eq('status', 'queued')
      .select()
      .maybeSingle();

    if (updateError) {
      console.error('[Supabase]: Legacy queue claim failed:', updateError.message);
      return null;
    }

    if (!claimedJob) return null;

    console.log(`[Supabase]: ⚡ Legacy queue claim acquired for Job ${claimedJob.id} by worker ${DatabaseService.workerInstanceId}`);
    return claimedJob;
  }

  async getNextQueuedJob(workerEnv: string) {
    // 0. Pre-flight node capacity check (Disk & Memory gate)
    const { QueueHealthGate } = require('./QueueHealthGate');
    const capacity = QueueHealthGate.checkCapacity();
    if (!capacity.allowed) {
      console.warn(`[Supabase Queue]: Throttling job claim — ${capacity.reason}`);
      return null;
    }

    // 1. Try Firebase / Local Queue first
    try {
      const fbJob = await firebaseDb.getNextQueuedJob();
      if (fbJob) {
        return {
          id: fbJob.id,
          user_id: fbJob.userId || (fbJob as any).user_id || '00000000-0000-0000-0000-000000000000',
          video_url: fbJob.videoUrl || (fbJob as any).video_url,
          videoUrl: fbJob.videoUrl || (fbJob as any).video_url,
          num_clips: fbJob.requestedClips || (fbJob as any).num_clips || 3,
          numClips: fbJob.requestedClips || (fbJob as any).num_clips || 3,
          status: 'processing',
          progress: 5,
          payload: fbJob.metadata || (fbJob as any).payload || {},
          metadata: fbJob.metadata || (fbJob as any).payload || {},
          created_at: fbJob.createdAt || (fbJob as any).created_at,
          updated_at: new Date().toISOString(),
        };
      }
    } catch {}

    // 2. Try RPC
    if (!isSupabaseDisabled() && !isSupabaseCircuitOpen()) {
      try {
        const { data, error } = await this.db
          .rpc('claim_next_job', { 
            worker_id_text: DatabaseService.workerInstanceId,
            worker_env_text: workerEnv
          });
        
        if (!error && data && data.length > 0) {
          const job = data[0];
          console.log(`[Supabase]: 🔒 Secured lock on Job ${job.id} via RPC (Worker: ${DatabaseService.workerInstanceId})`);
          return job;
        }
      } catch {}

      // 3. Fallback to Legacy Queue Claiming
      try {
        return await this.getNextQueuedJobLegacy(workerEnv);
      } catch {
        return null;
      }
    }

    return null;
  }

  async logJobEvent(jobId: string, eventType: string, eventData: any = {}) {
    if (isSupabaseDisabled() || isSupabaseCircuitOpen()) return;
    try {
      const { error } = await this.db
        .from('job_events')
        .insert({
          job_id: jobId,
          event_type: eventType,
          event_data: eventData,
        });
      if (error && error.code !== 'PGRST204') {
        console.warn(`[Supabase]: Failed to log job event ${eventType}: ${error.message}`);
      }
    } catch (err: any) {
      console.warn(`[Supabase]: Job event logging error: ${err.message}`);
    }
  }


  async saveNexusSignal(signal: any) {
    const { data, error } = await this.db
      .from('nexus_signals')
      .insert(signal);
    if (error) throw error;
    return data;
  }

  async getLatestNexusSignals(limit = 10) {
    const { data, error } = await this.db
      .from('nexus_signals')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return data;
  }

  async saveClipEnhancement(enhancement: any) {
    const { data, error } = await this.db
      .from('clip_enhancements')
      .upsert(enhancement);
    if (error) throw error;
    return data;
  }

  async getClipEnhancement(hash: string) {
    const { data, error } = await this.db
      .from('clip_enhancements')
      .select('*')
      .eq('transcript_hash', hash)
      .single();
    if (error && error.code !== 'PGRST116') throw error; // Ignore not found error
    return data;
  }

  /**
   * EX-WORK-02: Reclaim orphaned/stalled jobs back to 'queued' state.
   * Jobs stuck in processing-like states for more than `staleThresholdMs`
   * without a heartbeat update are considered abandoned.
   */
  async reclaimOrphanedJobs(staleThresholdMs = 15 * 60000): Promise<string[]> {
    const localReclaimed: string[] = [];
    try {
      localReclaimed.push(...firebaseDb.reclaimOrphanedJobs(staleThresholdMs));
    } catch {}

    const staleTimestamp = new Date(Date.now() - staleThresholdMs).toISOString();
    const reclaimQuery = (updates: Record<string, any>) => this.db
      .from('jobs')
      .update(updates)
      .in('status', ['processing', 'cutting', 'captioning', 'transcribing', 'detecting_clips', 'recovering'])
      .lt('heartbeat_at', staleTimestamp)
      .select('id');

    try {
      let { data, error } = await reclaimQuery({
        status: 'queued',
        locked_by: null,
        updated_at: new Date().toISOString(),
      });

      if (error && this.isMissingColumnError(error, 'locked_by')) {
        ({ data, error } = await reclaimQuery({
          status: 'queued',
          updated_at: new Date().toISOString(),
        }));
      }

      if (!error && data) {
        return [...localReclaimed, ...data.map((j: any) => j.id)];
      }
    } catch {}

    return localReclaimed;
  }

  async reclaimOrphanedRenderJobs(staleThresholdMs = 10 * 60000): Promise<string[]> {
    if (isSupabaseDisabled() || isSupabaseCircuitOpen()) return [];
    const staleTimestamp = new Date(Date.now() - staleThresholdMs).toISOString();
    
    const { data, error } = await this.db
      .from('render_jobs')
      .update({
        status: 'pending',
        locked_by: null,
        updated_at: new Date().toISOString(),
      })
      .in('status', ['claimed', 'rendering'])
      .lt('locked_at', staleTimestamp)
      .select('id');

    if (error) {
      console.error('[Supabase]: Failed to reclaim orphaned render jobs', error.message);
      return [];
    }
    return (data || []).map((j: any) => j.id);
  }
  // ==========================================
  // VOICEOVER STUDIO METHODS (NEW & LEGACY)
  // ==========================================

  async createVoiceoverClip(vcData: any) {
    const { data, error } = await this.db
      .from('voiceover_clips')
      .insert(vcData)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async getVoiceoverClipsBySource(sourceClipId: string) {
    try {
      const { data, error } = await this.db
        .from('voiceover_clips')
        .select('*')
        .eq('source_clip_id', sourceClipId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data || [];
    } catch (err: any) {
      console.warn(`[SupabaseService]: getVoiceoverClipsBySource failed (${sourceClipId}):`, err.message);
      return [];
    }
  }

  async getAllVoiceoverClipsByUser(userId: string) {
    try {
      const { data, error } = await this.db
        .from('voiceover_clips')
        .select('*, clips(*)')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data || [];
    } catch (err: any) {
      console.warn(`[SupabaseService]: getAllVoiceoverClipsByUser failed (${userId}):`, err.message);
      return [];
    }
  }

  // ==========================================
  // LEGACY VOICEOVER STUDIO METHODS (DEPRECATED)
  // ==========================================

  async createVoiceoverProject(projectData: any) {
    const { data, error } = await this.db
      .from('voiceover_projects')
      .insert(projectData)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async getVoiceoverProject(id: string) {
    const { data, error } = await this.db
      .from('voiceover_projects')
      .select('*, voiceover_segments(*)')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  }

  async updateVoiceoverProject(id: string, updates: any) {
    const { data, error } = await this.db
      .from('voiceover_projects')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async saveVoiceoverSegments(segments: any[]) {
    const { data, error } = await this.db
      .from('voiceover_segments')
      .upsert(segments)
      .select();
    if (error) throw error;
    return data;
  }

  async getVoiceoverSegments(projectId: string) {
    const { data, error } = await this.db
      .from('voiceover_segments')
      .select('*')
      .eq('project_id', projectId)
      .order('start_time', { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async deleteVoiceoverSegment(id: string) {
    const { error } = await this.db
      .from('voiceover_segments')
      .delete()
      .eq('id', id);
    if (error) throw error;
  }

  async getVoiceoverProjectsByUser(userId: string, limit = 10) {
    const { data, error } = await this.db
      .from('voiceover_projects')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return data;
  }

  // ==========================================
  // AGENCY & BUSINESS WORKSPACE FEATURES
  // ==========================================

  async createWorkspace(workspaceData: { name: string; owner_id: string; logo_url?: string }) {
    const { data, error } = await this.db
      .from('workspaces')
      .insert({
        ...workspaceData,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { id: 'mock-workspace-id', ...workspaceData };
  }

  async addWorkspaceMember(memberData: { workspace_id: string; user_id: string; role: 'owner' | 'editor' | 'viewer' }) {
    const { data, error } = await this.db
      .from('workspace_members')
      .insert({
        ...memberData,
        created_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { id: 'mock-member-id', ...memberData };
  }

  async getWorkspaceMembers(workspaceId: string) {
    const { data, error } = await this.db
      .from('workspace_members')
      .select('*')
      .eq('workspace_id', workspaceId);
    if (error) throw error;
    return data || [];
  }

  async scheduleClipPublication(scheduleData: { clip_id: string; platform: 'tiktok' | 'instagram' | 'youtube'; scheduled_at: string; status: 'pending' | 'published' }) {
    const { data, error } = await this.db
      .from('content_calendar')
      .insert({
        ...scheduleData,
        created_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { id: 'mock-calendar-id', ...scheduleData };
  }

  async getScheduledCalendarClips(workspaceId: string) {
    const { data, error } = await this.db
      .from('content_calendar')
      .select('*, clips(*)')
      .order('scheduled_at', { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async createABTestCampaign(campaignData: { name: string; original_clip_id: string; status: 'active' | 'completed' }) {
    const { data, error } = await this.db
      .from('ab_test_campaigns')
      .insert({
        ...campaignData,
        created_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { id: 'mock-ab-campaign-id', ...campaignData };
  }

  async addVariantToABTest(variantData: { campaign_id: string; variant_name: string; clip_id: string; hook_text: string; clicks?: number; views?: number }) {
    const { data, error } = await this.db
      .from('ab_test_variants')
      .insert({
        ...variantData,
        clicks: variantData.clicks || 0,
        views: variantData.views || 0,
        created_at: new Date().toISOString()
      })
      .select()
      .single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { id: 'mock-variant-id', ...variantData };
  }

  /**
   * Automatically purges clips older than retention hours (default: 24h) from Supabase,
   * cloud storage (B2/S3), and the active queue via canonical RetentionService.
   */
  async purgeOldClips(retentionHours = 24): Promise<{ deletedCount: number; keysRemoved: string[] }> {
    try {
      const { RetentionService } = require('./RetentionService');
      const telemetry = await RetentionService.getInstance().run();
      return {
        deletedCount: telemetry.deleted,
        keysRemoved: telemetry.keysRemoved,
      };
    } catch (err: any) {
      console.error(`[Supabase Purge]: Error during clip purge:`, err.message);
      return { deletedCount: 0, keysRemoved: [] };
    }
  }
}

