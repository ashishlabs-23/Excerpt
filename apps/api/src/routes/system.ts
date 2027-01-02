import { Router, Request, Response } from 'express';
import os from 'os';
import { DatabaseService, isSupabaseCircuitOpen } from '../services/supabaseService';
import { firebaseDb } from '../services/firebaseService';
import { requireUserJWT } from '../middleware/firebaseAuth';
import { adminAuth } from '../middleware/adminAuth';
import { AIService } from '../services/aiService';
import { EnvironmentInspector } from '../services/download/EnvironmentInspector';
import { getBinaryPath } from '../services/videoProcessor';
import { RetentionService } from '../services/RetentionService';
import { workerRegistry } from '../index';
const router: Router = Router();
const db = new DatabaseService();
const aiService = new AIService();

function shouldUseFirebasePrimary(): boolean {
  return process.env.DB_PROVIDER === 'firebase' || !process.env.SUPABASE_URL || isSupabaseCircuitOpen();
}

function getJobCreatedAt(j: any): string | null {
  return j?.createdAt || j?.created_at || null;
}

function getJobUpdatedAt(j: any): string | null {
  return j?.updatedAt || j?.updated_at || j?.createdAt || j?.created_at || null;
}

function getJobFailedReason(j: any): string | null {
  return j?.failedReason || j?.failed_reason || j?.error || null;
}

function getJobVideoUrl(j: any): string | null {
  return j?.videoUrl || j?.video_url || null;
}

function getJobPerformanceMetrics(j: any): any {
  return j?.performance_metrics || j?.performanceMetrics || null;
}

function getJobPayload(j: any): any {
  return j?.payload || j?.metadata || null;
}

// Git commit SHA injected at build time by Render / CI, or read from env.
// Used to correlate dashboard data with a specific deployment for debugging.
const GIT_COMMIT = process.env.GIT_COMMIT || process.env.RENDER_GIT_COMMIT || 'local';
const BUILD_TIMESTAMP = process.env.BUILD_TIMESTAMP || new Date().toISOString();
const API_VERSION = process.env.API_VERSION || '1.0.0';
const SCHEMA_VERSION = process.env.SCHEMA_VERSION || '1.0.0';
const WORKER_PROTOCOL_VERSION = process.env.WORKER_PROTOCOL_VERSION || '1.0.0';
const DASHBOARD_PROTOCOL_VERSION = process.env.DASHBOARD_PROTOCOL_VERSION || '1.0.0';

import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';

const execFileAsync = promisify(execFile);

function getWorkerHealthSnapshot() {
  const now = Date.now();
  const workers = workerRegistry.map((w) => ({
    name: w.label,
    pid: w.pid,
    running: w.running,
    stopped: w.stopped,
    restarts: w.restartCount,
    uptimeSeconds: w.startedAt && w.running ? Math.floor((now - w.startedAt) / 1000) : null,
  }));
  return {
    healthy: workers.length > 0 && workers.every((w) => w.running),
    workers,
  };
}

// GET /api/system/health - Liveness & capacity. Fast, lightweight, real-time telemetry.
router.get('/health', (req: Request, res: Response) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const memUsagePercent = ((totalMem - freeMem) / totalMem) * 100;

  // 1. Worker fleet status
  const totalWorkers = workerRegistry.length || 3;
  const runningWorkers = workerRegistry.filter(w => w.running).length;
  const workerRatio = totalWorkers > 0 ? (runningWorkers / totalWorkers) : 1;

  // 2. Active background processing jobs
  let activeJobs = 0;
  try {
    const localDbPath = path.join(process.cwd(), 'temp', 'local_db.json');
    if (fs.existsSync(localDbPath)) {
      const localDb = JSON.parse(fs.readFileSync(localDbPath, 'utf8'));
      activeJobs = localDb.jobs?.filter((j: any) => j.status === 'processing').length || 0;
    }
  } catch {}

  // 3. Dynamic Live AI Capacity (0 - 100%)
  // Base available RAM headroom (up to 60 pts)
  const memHeadroom = Math.max(0, 100 - memUsagePercent) * 0.6;
  // Worker fleet health (up to 40 pts)
  const workerHeadroom = workerRatio * 40;
  // Active job load deduction (15 pts per concurrent processing job)
  const jobLoadDeduction = activeJobs * 15;

  let capacity = Math.round(memHeadroom + workerHeadroom - jobLoadDeduction);
  capacity = Math.max(5, Math.min(99, capacity));

  let status: 'active' | 'degraded' | 'offline' = 'active';
  if (runningWorkers === 0 || capacity < 10) {
    status = 'offline';
  } else if (workerRatio < 1 || capacity < 30) {
    status = 'degraded';
  }

  res.json({
    status,
    capacity,
    workers: {
      total: totalWorkers,
      running: runningWorkers,
    },
    activeJobs,
    memoryUsagePercent: Math.round(memUsagePercent),
    commit: GIT_COMMIT,
    buildTime: BUILD_TIMESTAMP,
    version: API_VERSION
  });
});

// GET /api/system/live - Operational runtime state & worker heartbeats
router.get('/live', requireUserJWT, async (req: Request, res: Response) => {
  try {
    // 1. Calculate system memory usage
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memUsagePercent = (usedMem / totalMem) * 100;

    // 2. Count and fetch active background jobs
    const getLiveJobsFromFirebase = async () => {
      const fbJobs = await firebaseDb.listAllJobs(100);
      const active = fbJobs
        .filter((j: any) => j.status === 'processing' || j.status === 'queued')
        .sort((a: any, b: any) => new Date(getJobUpdatedAt(b) || 0).getTime() - new Date(getJobUpdatedAt(a) || 0).getTime())
        .slice(0, 10)
        .map((j: any) => ({
          id: j.id,
          status: j.status,
          progress: j.progress ?? 0,
          video_url: getJobVideoUrl(j),
          updated_at: getJobUpdatedAt(j),
        }));
      if (active.length > 0) return active;

      const localDbPath = path.join(process.cwd(), 'temp', 'local_db.json');
      if (fs.existsSync(localDbPath)) {
        try {
          const localDb = JSON.parse(await fs.promises.readFile(localDbPath, 'utf8'));
          return localDb.jobs?.filter((j: any) => j.status === 'processing' || j.status === 'queued').slice(0, 10) || [];
        } catch {}
      }
      return [];
    };

    let activeJobCount = 0;
    let processingJobs: any[] = [];
    if (shouldUseFirebasePrimary()) {
      processingJobs = await getLiveJobsFromFirebase();
      activeJobCount = processingJobs.length;
    } else {
      try {
        const { data: activeJobs, error } = await db.getSupabase()
          .from('jobs')
          .select('id, status, progress, video_url, updated_at')
          .in('status', ['processing', 'queued'])
          .order('updated_at', { ascending: false })
          .limit(10);
        if (error) throw error;
        processingJobs = activeJobs || [];
        activeJobCount = processingJobs.length;
      } catch (err: any) {
        console.warn('[SystemRoute]: Live check Supabase query failed, falling back to Firebase/local DB:', err.message);
        processingJobs = await getLiveJobsFromFirebase();
        activeJobCount = processingJobs.length;
      }
    }

    // 3. Determine system status deterministically based on load
    const capacity = Math.max(5, Math.min(99, 100 - (activeJobCount * 15)));
    let status = capacity < 20 ? 'degraded' : 'active';
    if (capacity < 5) status = 'offline';

    const workersSnapshot = getWorkerHealthSnapshot();

    res.json({
      version: 1,
      generatedAt: new Date().toISOString(),
      serverTime: new Date().toISOString(),
      commit: GIT_COMMIT,
      status,
      capacity: Math.round(capacity),
      activeJobs: activeJobCount,
      activeJobCount,
      processingJobs,
      memoryUsage: Math.round(memUsagePercent),
      uptime: process.uptime(),
      workers: workersSnapshot,
      workerRegistry: workerRegistry.map(w => ({
        label: w.label,
        pid: w.pid,
        running: w.running,
        restartCount: w.restartCount,
        uptime: w.startedAt ? Date.now() - w.startedAt : 0
      })),
      versions: {
        commit: GIT_COMMIT,
        branch: process.env.GIT_BRANCH || process.env.RENDER_GIT_BRANCH || 'unknown',
        tag: process.env.GIT_TAG || 'none',
        buildNumber: process.env.BUILD_NUMBER || 'local',
        nodeVersion: process.version,
        workerVersion: process.env.WORKER_VERSION || '1.0.0',
        downloadEngineVersion: process.env.DOWNLOAD_ENGINE_VERSION || 'yt-dlp',
        apiVersion: API_VERSION,
        schemaVersion: SCHEMA_VERSION,
        workerProtocolVersion: WORKER_PROTOCOL_VERSION,
        dashboardProtocolVersion: DASHBOARD_PROTOCOL_VERSION,
        buildTimestamp: BUILD_TIMESTAMP
      }
    });
  } catch (error: any) {
    res.status(500).json({ status: 'degraded', capacity: 0, error: error.message });
  }
});

// GET /api/system/self-test - Active dependency verification
router.get('/self-test', requireUserJWT, async (req: Request, res: Response) => {
  const checks: any[] = [];
  let overall = 'PASS';

  // Helper to run checks
  const runCheck = async (name: string, fn: () => Promise<void>) => {
    const start = Date.now();
    try {
      await fn();
      checks.push({ name, status: 'PASS', latency_ms: Date.now() - start });
    } catch (err: any) {
      checks.push({ name, status: 'FAIL', latency_ms: Date.now() - start, error: err.message });
      overall = 'FAIL';
    }
  };

  // 1. Supabase Check
  await runCheck('Supabase', async () => {
    const { error } = await db.getSupabase().from('jobs').select('id').limit(1);
    if (error) throw error;
  });

  // 2. FFmpeg Check
  await runCheck('FFmpeg', async () => {
    await execFileAsync(getBinaryPath('ffmpeg'), ['-version'], { timeout: 5000 });
  });

  // 3. yt-dlp Check
  await runCheck('yt-dlp', async () => {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 5000 });
  });

  // 4. B2 Check
  await runCheck('Backblaze B2', async () => {
    if (!process.env.B2_KEY_ID || !process.env.B2_APPLICATION_KEY) {
      throw new Error('B2 credentials missing');
    }
  });

  // 5. Groq / AI Check
  await runCheck('AI Providers (Groq)', async () => {
    if (!process.env.GROQ_API_KEY) {
      throw new Error('GROQ_API_KEY missing');
    }
  });

  // 6. Filesystem Check
  await runCheck('Filesystem (Temp Dir)', async () => {
    const tempDir = path.join(process.cwd(), 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const testFile = path.join(tempDir, '.self-test');
    fs.writeFileSync(testFile, 'ok');
    fs.unlinkSync(testFile);
  });

  res.json({ overall, checks });
});

// GET /api/system/metrics/history - Historical daily metrics
router.get('/metrics/history', requireUserJWT, async (req: Request, res: Response) => {
  if (shouldUseFirebasePrimary()) {
    return res.json({ data: [] });
  }
  try {
    const { data, error } = await db.getSupabase()
      .from('system_metrics_daily')
      .select('*')
      .order('date', { ascending: true })
      .limit(30);

    if (error) {
      if (error.code === '42P01') {
        // Table doesn't exist yet, return empty for dashboard safety
        return res.json({ data: [] });
      }
      throw error;
    }
    res.json({ data: data || [] });
  } catch (error: any) {
    console.warn('[SystemRoute]: Metrics history query failed, falling back to empty list:', error.message);
    res.json({ data: [] });
  }
});

// GET /api/system/quality-metrics
router.get('/quality-metrics', requireUserJWT, async (req: Request, res: Response) => {
  const getQualityJobsFromFirebase = async (): Promise<any[]> => {
    const fbJobs = await firebaseDb.listAllJobs(500);
    if (fbJobs.length > 0) return fbJobs;
    const localDbPath = path.join(process.cwd(), 'temp', 'local_db.json');
    if (fs.existsSync(localDbPath)) {
      try {
        const localDb = JSON.parse(fs.readFileSync(localDbPath, 'utf8'));
        return localDb.jobs || [];
      } catch {}
    }
    return [];
  };

  try {
    let jobs: any[] = [];
    if (shouldUseFirebasePrimary()) {
      jobs = await getQualityJobsFromFirebase();
    } else {
      try {
        const { data, error: jobsError } = await db.getSupabase()
          .from('jobs')
          .select('status, performance_metrics, failed_reason, payload')
          .order('created_at', { ascending: false })
          .limit(500);

        if (jobsError) throw jobsError;
        jobs = data || [];
      } catch (err: any) {
        console.warn('[SystemRoute]: Quality metrics Supabase query failed, falling back to Firebase/local DB:', err.message);
        jobs = await getQualityJobsFromFirebase();
      }
    }

    // Calculate metrics
    let draftTotal = 0;
    let draftCount = 0;
    let qualityTotal = 0;
    let qualityCount = 0;
    let explorerTotal = 0;
    let explorerCount = 0;
    let cacheHits = 0;
    let totalJobsEvaluatedForCache = 0;
    let totalFailures = 0;
    let totalCompleted = 0;

    for (const job of jobs || []) {
      const pm = getJobPerformanceMetrics(job);
      const payload = getJobPayload(job);
      const isCompleted = job.status === 'completed';
      const isFailed = job.status === 'failed';

      if (isFailed) {
        totalFailures++;
      }
      if (isCompleted) {
        totalCompleted++;
      }

      if (pm && typeof pm === 'object') {
        const runtimeMs = pm.total || 0;
        const runtimeSec = runtimeMs / 1000;
        const genMode = pm.generation_mode || payload?.generation_mode || 'ai';
        const hit = pm.cache_hit === true;

        if (genMode === 'heuristic' || genMode === 'draft') {
          if (isCompleted && runtimeSec > 0) {
            draftTotal += runtimeSec;
            draftCount++;
          }
        } else if (genMode === 'ai' || genMode === 'quality') {
          if (isCompleted && runtimeSec > 0) {
            qualityTotal += runtimeSec;
            qualityCount++;
          }
        } else if (genMode === 'recovery' || payload?.intent === 'discovery') {
          if (isCompleted && runtimeSec > 0) {
            explorerTotal += runtimeSec;
            explorerCount++;
          }
        }

        if (isCompleted || isFailed) {
          totalJobsEvaluatedForCache++;
          if (hit) cacheHits++;
        }
      }
    }

    const draftRuntime = draftCount > 0 ? Number((draftTotal / draftCount).toFixed(1)) : null;
    const qualityRuntime = qualityCount > 0 ? Number((qualityTotal / qualityCount).toFixed(1)) : null;
    const generateMoreRuntime = explorerCount > 0 ? Number((explorerTotal / explorerCount).toFixed(1)) : null;
    const cacheHitRate = totalJobsEvaluatedForCache > 0
      ? Number(((cacheHits / totalJobsEvaluatedForCache) * 100).toFixed(1))
      : null;

    const totalJobsCount = jobs?.length || 0;
    const renderFailures = totalJobsCount > 0
      ? Number(((totalFailures / totalJobsCount) * 100).toFixed(1))
      : null;

    res.json({
      draftRuntime,
      qualityRuntime,
      generateMoreRuntime,
      cacheHitRate,
      duplicateRate: null,
      renderFailures,
      userAcceptanceRate: null,
      arenaWinRate: null,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/system/dashboard
// Aggregated operations dashboard: deployment, workers, pipeline, storage,
// AI providers, and download strategy stats — all from real data sources.
// Frontend cards consume slices of this single response.
// ─────────────────────────────────────────────────────────────────────────────
const PIPELINE_STAGE_NAMES = [
  'ACQUISITION',          // Input / Download
  'NORMALIZATION',        // Media probe, audio extraction, format normalization
  'PERCEPTION',           // Unified perception: ASR, vision, audio events
  'UNDERSTANDING',        // AI analysis, category classification, story graph
  'CANDIDATES',           // Segmentation + candidate clip generation
  'RANKING',              // Score, rank, and filter candidates
  'DIRECTOR',             // Boundary refinement + framing (P6)
  'RENDER',               // FFmpeg encode + caption burn-in
  'DELIVERY',             // Upload to storage + delivery validation
];

function buildPipelineStagesFromJobs(jobs: any[]) {
  const total = jobs.length;
  const completed = jobs.filter((j: any) => j.status === 'completed').length;
  const failed = jobs.filter((j: any) => j.status === 'failed').length;
  const processing = jobs.filter((j: any) => j.status === 'processing').length;
  const queued = jobs.filter((j: any) => j.status === 'queued').length;

  const stageTotals: Record<string, { totalMs: number; count: number; failures: number }> = {};
  for (const s of PIPELINE_STAGE_NAMES) {
    stageTotals[s] = { totalMs: 0, count: 0, failures: 0 };
  }

  for (const job of jobs) {
    const pm = getJobPerformanceMetrics(job);
    if (pm && typeof pm === 'object') {
      if (pm.download_ms)      { stageTotals['ACQUISITION'].totalMs += pm.download_ms;      stageTotals['ACQUISITION'].count++; }
      if (pm.transcription_ms) { stageTotals['PERCEPTION'].totalMs += pm.transcription_ms;  stageTotals['PERCEPTION'].count++; }
      if (pm.ai_analysis_ms)   { stageTotals['UNDERSTANDING'].totalMs += pm.ai_analysis_ms; stageTotals['UNDERSTANDING'].count++; }
      if (pm.ranking_ms)       { stageTotals['RANKING'].totalMs += pm.ranking_ms;            stageTotals['RANKING'].count++; }
      if (pm.render_ms)        { stageTotals['RENDER'].totalMs += pm.render_ms;              stageTotals['RENDER'].count++; }
      if (pm.upload_ms)        { stageTotals['DELIVERY'].totalMs += pm.upload_ms;            stageTotals['DELIVERY'].count++; }
    }

    const failedReason = getJobFailedReason(job);
    if (job.status === 'failed' && failedReason) {
      const r = String(failedReason).toLowerCase();
      if (r.includes('download') || r.includes('yt-dlp') || r.includes('ytdlp') || r.includes('bot') || r.includes('strategy'))
        stageTotals['ACQUISITION'].failures++;
      else if (r.includes('probe') || r.includes('ffprobe') || r.includes('normalize'))
        stageTotals['NORMALIZATION'].failures++;
      else if (r.includes('transcri') || r.includes('whisper') || r.includes('groq'))
        stageTotals['PERCEPTION'].failures++;
      else if (r.includes('ai') || r.includes('gemini') || r.includes('classif') || r.includes('story'))
        stageTotals['UNDERSTANDING'].failures++;
      else if (r.includes('segment') || r.includes('candidate') || r.includes('clip'))
        stageTotals['CANDIDATES'].failures++;
      else if (r.includes('rank'))
        stageTotals['RANKING'].failures++;
      else if (r.includes('director') || r.includes('frame') || r.includes('reframe') || r.includes('caption'))
        stageTotals['DIRECTOR'].failures++;
      else if (r.includes('render') || r.includes('ffmpeg') || r.includes('encode'))
        stageTotals['RENDER'].failures++;
      else if (r.includes('upload') || r.includes('storage') || r.includes('b2') || r.includes('deliver'))
        stageTotals['DELIVERY'].failures++;
    }
  }

  const pipelineStages: any[] = PIPELINE_STAGE_NAMES.map((name) => {
    const s = stageTotals[name];
    const avgMs = s.count > 0 ? Math.round(s.totalMs / s.count) : null;
    return {
      name,
      avgDurationMs: avgMs,
      failures24h: s.failures,
      status: s.failures > 5 ? 'degraded' : 'healthy',
    };
  });

  // successRate is null when < 5 jobs exist to avoid misleading 100% on cold-start
  const successRate = total >= 5 ? Math.round((completed / total) * 100) : null;

  pipelineStages.push({
    name: 'SUMMARY',
    total24h: total,
    completed24h: completed,
    failed24h: failed,
    processing,
    queued,
    successRate,
  });

  return pipelineStages;
}

function buildStorageDataFromClips(clips: any[]) {
  const totalClips = clips.length;
  const uploadedClips = clips.filter(
    (c: any) => c.status === 'uploaded' || (!c.status && Boolean(c.videoUrl || c.video_url || c.storage_path))
  ).length;
  const failedClips = clips.filter((c: any) => c.status === 'failed').length;
  const pendingClips = clips.filter((c: any) => c.status === 'processing' || c.status === 'queued').length;

  return {
    totalClips,
    uploadedClips,
    failedClips,
    pendingClips,
    lastSweptAt: null,
    provider: 'Backblaze B2',
    status: failedClips > 10 ? 'degraded' : 'healthy',
  };
}

function buildDownloadStrategiesFromJobs(jobs: any[]) {
  const strategyMap: Record<string, { attempts: number; successes: number; totalSpeedMbps: number; speedCount: number; totalDurationMs: number; durationCount: number; failures: Record<string, number> }> = {};

  for (const job of jobs) {
    const pm = getJobPerformanceMetrics(job);
    if (!pm || typeof pm !== 'object') continue;

    const downloadAttempts = (pm.download_attempts || pm.downloadAttempts) as any[];
    if (!Array.isArray(downloadAttempts)) continue;

    for (const attempt of downloadAttempts) {
      const sid = attempt.strategyId || attempt.client || 'unknown';
      if (!strategyMap[sid]) {
        strategyMap[sid] = { attempts: 0, successes: 0, totalSpeedMbps: 0, speedCount: 0, totalDurationMs: 0, durationCount: 0, failures: {} };
      }
      const s = strategyMap[sid];
      s.attempts++;
      const isSuccess = attempt.result === 'success';
      if (isSuccess) s.successes++;

      if (attempt.downloadSpeedMbps) {
        s.totalSpeedMbps += attempt.downloadSpeedMbps;
        s.speedCount++;
      }
      if (attempt.duration_ms) {
        s.totalDurationMs += attempt.duration_ms;
        s.durationCount++;
      }
      if (!isSuccess && attempt.failureCategory) {
        s.failures[attempt.failureCategory] = (s.failures[attempt.failureCategory] || 0) + 1;
      }
    }
  }

  return Object.entries(strategyMap).map(([id, s]) => ({
    id,
    attempts: s.attempts,
    successes: s.successes,
    successRate: s.attempts > 0 ? Math.round((s.successes / s.attempts) * 100) : 0,
    avgSpeedMbps: s.speedCount > 0 ? Math.round((s.totalSpeedMbps / s.speedCount) * 10) / 10 : null,
    avgDurationMs: s.durationCount > 0 ? Math.round(s.totalDurationMs / s.durationCount) : null,
    topFailure: Object.entries(s.failures).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  })).sort((a, b) => b.attempts - a.attempts);
}

router.get('/dashboard', requireUserJWT, async (req: Request, res: Response) => {
  // ── 1. Deployment Info (computed in-process; no self-HTTP fetch) ───────────
  const workersData = getWorkerHealthSnapshot();
  let deploymentInfo: any = {};
  try {
    let envSnapshot: any = (EnvironmentInspector as any).cache || {};
    if (!envSnapshot.nodeVersion) {
      try {
        envSnapshot = await Promise.race([
          EnvironmentInspector.getSnapshot(),
          new Promise<any>((resolve) => {
            const t = setTimeout(() => resolve({}), 100);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
      } catch {}
    } else {
      EnvironmentInspector.getSnapshot().catch(() => {});
    }
    const b2Configured = Boolean(
      (process.env.B2_KEY_ID || process.env.B2_APPLICATION_KEY_ID) &&
      process.env.B2_APPLICATION_KEY &&
      process.env.B2_BUCKET_NAME
    );
    let retentionStatus: any = 'idle';
    try {
      retentionStatus = RetentionService.getLatestTelemetry() || 'idle';
    } catch {
      retentionStatus = null;
    }
    deploymentInfo = {
      environment: process.env.NODE_ENV || 'development',
      branch: process.env.RENDER_GIT_BRANCH || 'master',
      commit: GIT_COMMIT,
      buildTime: BUILD_TIMESTAMP,
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      schemaVersion: 'v6.3',
      versions: {
        node: process.version,
        ffmpeg: envSnapshot.ffmpegVersion || 'unknown',
        ytDlp: envSnapshot.ytDlpVersion || 'unknown',
        workerVersion: 'Gen-4',
        downloadEngineVersion: '2.0.0',
      },
      health: {
        workers: workersData.healthy ? 'healthy' : 'degraded',
        database: shouldUseFirebasePrimary() ? 'firebase' : 'connected',
        redis: 'not_configured',
        storage: b2Configured ? 'connected' : 'local_disk',
        retention: retentionStatus,
      },
    };
  } catch (e: any) {
    deploymentInfo = { error: 'Health details unavailable', message: e.message };
  }

  let fbJobsCache: any[] | null = null;
  const getFbJobs = async () => {
    if (!fbJobsCache) {
      fbJobsCache = await firebaseDb.listAllJobs(500);
    }
    return fbJobsCache;
  };

  // ── 3. Pipeline Stage Health ───────────────────────────────────────────────
  let pipelineStages: any[] = [];
  const since24hMs = Date.now() - 24 * 60 * 60 * 1000;
  const since24h = new Date(since24hMs).toISOString();

  if (shouldUseFirebasePrimary()) {
    try {
      const allFbJobs = await getFbJobs();
      const recentFbJobs = allFbJobs.filter((j: any) => {
        const ts = getJobCreatedAt(j) || getJobUpdatedAt(j);
        return !ts || new Date(ts).getTime() >= since24hMs;
      });
      pipelineStages = buildPipelineStagesFromJobs(recentFbJobs);
    } catch (e: any) {
      pipelineStages = [{ error: e.message }];
    }
  } else {
    try {
      const supabase = db.getSupabase();
      const { data: recentJobs, error: jobsError } = await supabase
        .from('jobs')
        .select('status, progress, failed_reason, performance_metrics, payload, created_at, updated_at')
        .gte('created_at', since24h)
        .order('created_at', { ascending: false })
        .limit(500);

      if (jobsError) throw jobsError;
      pipelineStages = buildPipelineStagesFromJobs(recentJobs || []);
    } catch (e: any) {
      console.warn('[SystemRoute]: Dashboard pipeline query failed, falling back to Firebase:', e.message);
      try {
        const allFbJobs = await getFbJobs();
        const recentFbJobs = allFbJobs.filter((j: any) => {
          const ts = getJobCreatedAt(j) || getJobUpdatedAt(j);
          return !ts || new Date(ts).getTime() >= since24hMs;
        });
        pipelineStages = buildPipelineStagesFromJobs(recentFbJobs);
      } catch (fbErr: any) {
        pipelineStages = [{ error: fbErr.message }];
      }
    }
  }

  // ── 4. Storage Integrity ───────────────────────────────────────────────────
  let storageData: any = {};
  if (shouldUseFirebasePrimary()) {
    try {
      const fbClips = await firebaseDb.listAllClipRecords(500);
      storageData = buildStorageDataFromClips(fbClips);
    } catch (e: any) {
      storageData = { error: e.message };
    }
  } else {
    try {
      const supabase = db.getSupabase();
      const [totalRes, uploadedRes, failedRes, pendingRes] = await Promise.all([
        supabase.from('clips').select('*', { count: 'exact', head: true }),
        supabase.from('clips').select('*', { count: 'exact', head: true }).eq('status', 'uploaded'),
        supabase.from('clips').select('*', { count: 'exact', head: true }).eq('status', 'failed'),
        supabase.from('clips').select('*', { count: 'exact', head: true }).in('status', ['processing', 'queued']),
      ]);

      if (totalRes.error) throw totalRes.error;
      if (uploadedRes.error) throw uploadedRes.error;
      if (failedRes.error) throw failedRes.error;
      if (pendingRes.error) throw pendingRes.error;

      const failedClips = failedRes.count || 0;
      storageData = {
        totalClips: totalRes.count || 0,
        uploadedClips: uploadedRes.count || 0,
        failedClips,
        pendingClips: pendingRes.count || 0,
        lastSweptAt: null,
        provider: 'Backblaze B2',
        status: failedClips > 10 ? 'degraded' : 'healthy',
      };
    } catch (e: any) {
      console.warn('[SystemRoute]: Dashboard storage query failed, falling back to Firebase:', e.message);
      try {
        const fbClips = await firebaseDb.listAllClipRecords(500);
        storageData = buildStorageDataFromClips(fbClips);
      } catch (fbErr: any) {
        storageData = { error: fbErr.message };
      }
    }
  }

  // ── 5. AI Provider Status ─────────────────────────────────────────────────
  let aiProviders: any[] = [];
  try {
    const geminiKeys = (process.env.GOOGLE_AI_API_KEY || '').split(',').filter(Boolean);
    const groqKey = process.env.GROQ_API_KEY || '';
    const ollamaUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
    const lastTelemetry = (aiService as any).lastTelemetry;

    aiProviders = [
      {
        name: 'Gemini',
        role: 'primary',
        configured: geminiKeys.length > 0,
        keyCount: geminiKeys.length,
        activeKeyIndex: (aiService as any)._currentGeminiKeyIndex ?? 0,
        lastLatencyMs: lastTelemetry?.geminiMs ?? null,
        status: geminiKeys.length > 0 ? 'configured' : 'unconfigured',
      },
      {
        name: 'Groq',
        role: 'secondary',
        configured: !!groqKey,
        keyCount: groqKey ? 1 : 0,
        lastLatencyMs: lastTelemetry?.groqMs ?? null,
        status: groqKey ? 'configured' : 'unconfigured',
      },
      {
        name: 'Ollama',
        role: 'local_fallback',
        configured: true,
        endpoint: ollamaUrl,
        status: 'standby',
      },
      {
        name: 'Analysis Cache',
        role: 'cache_fallback',
        configured: true,
        status: 'always_available',
      },
    ];
  } catch (e: any) {
    aiProviders = [{ error: e.message }];
  }

  // ── 6. Download Strategy Stats ────────────────────────────────────────────
  let downloadStrategies: any[] = [];
  if (shouldUseFirebasePrimary()) {
    try {
      const allFbJobs = await getFbJobs();
      downloadStrategies = buildDownloadStrategiesFromJobs(allFbJobs);
    } catch (e: any) {
      downloadStrategies = [{ error: e.message }];
    }
  } else {
    try {
      const supabase = db.getSupabase();
      const { data: jobsWithPayload, error: dlError } = await supabase
        .from('jobs')
        .select('status, payload, performance_metrics')
        .not('payload', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1000);

      if (dlError) throw dlError;
      downloadStrategies = buildDownloadStrategiesFromJobs(jobsWithPayload || []);
    } catch (e: any) {
      console.warn('[SystemRoute]: Dashboard download strategy query failed, falling back to Firebase:', e.message);
      try {
        const allFbJobs = await getFbJobs();
        downloadStrategies = buildDownloadStrategiesFromJobs(allFbJobs);
      } catch (fbErr: any) {
        downloadStrategies = [{ error: fbErr.message }];
      }
    }
  }

  // ── Compose response ───────────────────────────────────────────────────────
  res.json({
    version: 1,
    generatedAt: new Date().toISOString(),
    serverTime: new Date().toISOString(),
    commit: GIT_COMMIT,
    deployment: deploymentInfo,
    workers: workersData,
    pipeline: pipelineStages,
    storage: storageData,
    providers: aiProviders,
    downloadStrategies,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/system/jobs/retry-telemetry
// Returns the last N jobs with their download_attempts telemetry for the
// RetryTelemetryCard and JobAttemptTimeline components.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/jobs/retry-telemetry', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    let jobs: any[] = [];

    if (shouldUseFirebasePrimary()) {
      jobs = await firebaseDb.listAllJobs(limit);
    } else {
      try {
        const supabase = db.getSupabase();
        const { data, error } = await supabase
          .from('jobs')
          .select('id, status, progress, video_url, failed_reason, created_at, updated_at, performance_metrics, payload')
          .order('updated_at', { ascending: false })
          .limit(limit);

        if (error) throw error;
        jobs = data || [];
      } catch (err: any) {
        console.warn('[SystemRoute]: Retry telemetry Supabase query failed, falling back to Firebase:', err.message);
        jobs = await firebaseDb.listAllJobs(limit);
      }
    }

    const enriched = (jobs || []).map((job: any) => {
      const pm = getJobPerformanceMetrics(job) || {};
      const downloadAttempts = pm.download_attempts || pm.downloadAttempts;
      return {
        id: job.id,
        status: job.status,
        progress: job.progress,
        videoUrl: getJobVideoUrl(job),
        failedReason: getJobFailedReason(job),
        createdAt: getJobCreatedAt(job),
        updatedAt: getJobUpdatedAt(job),
        downloadAttempts: Array.isArray(downloadAttempts) ? downloadAttempts : [],
        jobAttempts: Array.isArray(pm?.attempts) ? pm.attempts : [],
        totalDurationMs: pm?.total ?? null,
        generationMode: pm?.generation_mode ?? null,
      };
    });

    res.json({ jobs: enriched });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/system/jobs/:jobId
// Full per-job telemetry: performance_metrics, pipeline_summary, debug_data,
// stage timings, download_attempts, clips produced.
// Used by the Job Detail Inspector — the single debugging surface for one job.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/jobs/:jobId', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);

  try {
    let job: any = null;
    let clips: any[] = [];

    if (shouldUseFirebasePrimary()) {
      job = await firebaseDb.getJob(jobId);
      if (job) {
        clips = await firebaseDb.getClipsForJob(jobId);
      }
    } else {
      try {
        const supabase = db.getSupabase();
        const { data, error: jobErr } = await supabase
          .from('jobs')
          .select('*')
          .eq('id', jobId)
          .single();

        if (jobErr && jobErr.code !== 'PGRST116') throw jobErr;
        job = data;

        if (job) {
          try {
            const { data: clipsData } = await supabase
              .from('clips')
              .select('id, title, status, storage_url, duration, created_at, metadata')
              .eq('job_id', jobId)
              .order('created_at', { ascending: true });
            clips = clipsData || [];
          } catch {}
        } else {
          job = await firebaseDb.getJob(jobId);
          if (job) clips = await firebaseDb.getClipsForJob(jobId);
        }
      } catch (err: any) {
        console.warn(`[SystemRoute]: Job detail Supabase query failed for ${jobId}, falling back to Firebase:`, err.message);
        job = await firebaseDb.getJob(jobId);
        if (job) clips = await firebaseDb.getClipsForJob(jobId);
      }
    }

    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const pm = getJobPerformanceMetrics(job) ?? {};
    const ps = (job.pipeline_summary || job.pipelineSummary) ?? {};
    const dd = (job.debug_data || job.debugData) ?? {};

    const stageTimings = [
      { stage: 'Download',        ms: pm.download_ms        ?? null },
      { stage: 'Transcription',   ms: pm.transcription_ms   ?? null },
      { stage: 'Classification',  ms: pm.classification_ms  ?? null },
      { stage: 'AI Analysis',     ms: pm.ai_analysis_ms     ?? null },
      { stage: 'Nexus Modules',   ms: pm.nexus_ms           ?? null },
      { stage: 'Ranking',         ms: pm.ranking_ms         ?? null },
    ].filter(s => s.ms !== null);

    const downloadAttempts = pm.download_attempts || pm.downloadAttempts;

    res.json({
      version: 1,
      generatedAt: new Date().toISOString(),
      commit: GIT_COMMIT,
      job: {
        id: job.id,
        status: job.status,
        progress: job.progress,
        videoUrl: getJobVideoUrl(job),
        failedReason: getJobFailedReason(job),
        createdAt: getJobCreatedAt(job),
        updatedAt: getJobUpdatedAt(job),
        generationMode: pm.generation_mode ?? null,
        cacheHit: pm.cache_hit ?? null,
      },
      performance: {
        totalMs: pm.total ?? null,
        stageTimings,
      },
      downloadAttempts: Array.isArray(downloadAttempts) ? downloadAttempts : [],
      pipeline: {
        modulesRun:     Array.isArray(ps.modules_run)     ? ps.modules_run     : [],
        modulesSkipped: Array.isArray(ps.modules_skipped) ? ps.modules_skipped : [],
        modulesFailed:  Array.isArray(ps.modules_failed)  ? ps.modules_failed  : [],
      },
      debug: {
        stage:       dd.stage    ?? null,
        operation:   dd.operation ?? null,
        errorType:   dd.error_type ?? null,
        summary:     dd.summary  ?? null,
        stderrTail:  dd.stderr_tail ?? null,
        rawMessage:  dd.raw_message ?? null,
        timestamp:   dd.timestamp ?? null,
      },
      clips: (clips || []).map((c: any) => ({
        id:         c.id,
        title:      c.title,
        status:     c.status,
        storageUrl: c.storage_url || c.storageUrl || c.video_url || c.videoUrl || null,
        duration:   c.duration ?? (c.durationMs ? c.durationMs / 1000 : null),
        createdAt:  c.created_at || c.createdAt || null,
      })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── In-memory fallback if system_alerts table is missing ───────────────────
const MEMORY_ALERTS = new Map<string, any>();

function syncAlertsInMemory(generatedAlerts: any[]) {
  for (const a of generatedAlerts) {
    if (!MEMORY_ALERTS.has(a.id)) {
      MEMORY_ALERTS.set(a.id, { ...a, dbId: a.id, state: 'OPEN' });
    }
  }
  return Array.from(MEMORY_ALERTS.values()).filter(a => a.state !== 'RESOLVED');
}

async function syncAlertsToDb(supabase: any, generatedAlerts: any[]) {
  try {
    for (const a of generatedAlerts) {
      const { data, error } = await supabase
        .from('system_alerts')
        .select('id, state')
        .eq('alert_code', a.id)
        .in('state', ['OPEN', 'ACKNOWLEDGED'])
        .maybeSingle();

      if (error) {
        throw error;
      }

      if (!data) {
        const { error: insertErr } = await supabase.from('system_alerts').insert({
          alert_code: a.id,
          severity: a.severity,
          message: a.title + ' — ' + a.detail,
          state: 'OPEN',
          metadata: { detail: a.detail, detectedAt: a.detectedAt }
        });
        if (insertErr) throw insertErr;
      }
    }

    const { data: openAlerts, error: listErr } = await supabase
      .from('system_alerts')
      .select('*')
      .in('state', ['OPEN', 'ACKNOWLEDGED'])
      .order('created_at', { ascending: false });

    if (listErr) throw listErr;

    return (openAlerts || []).map((dbA: any) => ({
      id: dbA.alert_code,
      dbId: dbA.id,
      severity: dbA.severity,
      title: dbA.message.split(' — ')[0],
      detail: dbA.metadata?.detail ?? '',
      detectedAt: dbA.created_at,
      state: dbA.state,
      acknowledgedBy: dbA.acknowledged_by
    }));
  } catch {
    return syncAlertsInMemory(generatedAlerts);
  }
}

function appendJobFailureAlerts(jobs: any[], generatedAlerts: any[], nowIso: string) {
  const total = jobs.length;
  const failed = jobs.filter((j: any) => j.status === 'failed').length;
  const failRate = total > 0 ? (failed / total) * 100 : 0;

  if (total >= 3 && failRate >= 50) {
    generatedAlerts.push({
      id: 'high-failure-rate',
      severity: 'error',
      title: `High job failure rate: ${Math.round(failRate)}%`,
      detail: `${failed} of ${total} jobs failed in the last hour.`,
      detectedAt: nowIso,
    });
  }

  const dlFailures = jobs.filter((j: any) => {
    const reason = getJobFailedReason(j);
    return j.status === 'failed' && reason &&
      (String(reason).toLowerCase().includes('download') ||
       String(reason).toLowerCase().includes('strategy'));
  }).length;
  if (dlFailures >= 2) {
    generatedAlerts.push({
      id: 'download-failures',
      severity: 'warning',
      title: `${dlFailures} download failure(s) in last hour`,
      detail: 'All download strategies may be blocked. Check yt-dlp and cookies.',
      detectedAt: nowIso,
    });
  }
}

router.get('/alerts', requireUserJWT, async (req: Request, res: Response) => {
  const generatedAlerts: any[] = [];
  const now = new Date();
  const nowIso = now.toISOString();

  // ── 1. Worker crash-loops ──────────────────────────────────────────────────
  const wData = getWorkerHealthSnapshot();
  for (const w of wData.workers) {
    if (w.stopped) {
      generatedAlerts.push({
        id: `worker-crash-loop-${w.name}`,
        severity: 'error',
        title: `${w.name} crash-looped and stopped`,
        detail: `Restarted ${w.restarts} times. Manual restart required.`,
        detectedAt: nowIso,
      });
    } else if (!w.running) {
      generatedAlerts.push({
        id: `worker-down-${w.name}`,
        severity: 'error',
        title: `${w.name} is not running`,
        detail: `Worker is stopped with ${w.restarts} restart(s).`,
        detectedAt: nowIso,
      });
    } else if (w.restarts > 0) {
      generatedAlerts.push({
        id: `worker-restarts-${w.name}`,
        severity: 'warning',
        title: `${w.name} has restarted ${w.restarts} time(s)`,
        detail: `Uptime: ${w.uptimeSeconds ? Math.floor(w.uptimeSeconds / 60) + 'm' : 'unknown'}. Investigate logs.`,
        detectedAt: nowIso,
      });
    }
  }

  // ── 2. Job failure rate ───────────────────────────────────────────────────
  const since1hMs = Date.now() - 60 * 60 * 1000;
  const since1h = new Date(since1hMs).toISOString();
  if (shouldUseFirebasePrimary()) {
    try {
      const fbJobs = await firebaseDb.listAllJobs(200);
      const recentFbJobs = fbJobs.filter((j: any) => {
        const ts = getJobCreatedAt(j) || getJobUpdatedAt(j);
        return !ts || new Date(ts).getTime() >= since1hMs;
      });
      appendJobFailureAlerts(recentFbJobs, generatedAlerts, nowIso);
    } catch {}
  } else {
    try {
      const supabase = db.getSupabase();
      const { data: recentJobs, error } = await supabase
        .from('jobs')
        .select('status, failed_reason')
        .gte('created_at', since1h);

      if (error) throw error;
      appendJobFailureAlerts(recentJobs || [], generatedAlerts, nowIso);
    } catch {
      try {
        const fbJobs = await firebaseDb.listAllJobs(200);
        const recentFbJobs = fbJobs.filter((j: any) => {
          const ts = getJobCreatedAt(j) || getJobUpdatedAt(j);
          return !ts || new Date(ts).getTime() >= since1hMs;
        });
        appendJobFailureAlerts(recentFbJobs, generatedAlerts, nowIso);
      } catch {}
    }
  }

  // ── 3. Storage failures ───────────────────────────────────────────────────
  if (shouldUseFirebasePrimary()) {
    try {
      const fbClips = await firebaseDb.listAllClipRecords(200);
      const failedClips = fbClips.filter((c: any) => c.status === 'failed').length;
      if (failedClips > 20) {
        generatedAlerts.push({
          id: 'storage-clip-failures',
          severity: 'error',
          title: `${failedClips} clips in failed state`,
          detail: 'Run StorageIntegrityMonitor.sweepDriftedClips() to diagnose.',
          detectedAt: nowIso,
        });
      }
    } catch {}
  } else {
    try {
      const supabase = db.getSupabase();
      const { count: failedClips, error } = await supabase
        .from('clips')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'failed');

      if (error) throw error;

      if ((failedClips ?? 0) > 20) {
        generatedAlerts.push({
          id: 'storage-clip-failures',
          severity: 'error',
          title: `${failedClips} clips in failed state`,
          detail: 'Run StorageIntegrityMonitor.sweepDriftedClips() to diagnose.',
          detectedAt: nowIso,
        });
      }
    } catch {
      try {
        const fbClips = await firebaseDb.listAllClipRecords(200);
        const failedClips = fbClips.filter((c: any) => c.status === 'failed').length;
        if (failedClips > 20) {
          generatedAlerts.push({
            id: 'storage-clip-failures',
            severity: 'error',
            title: `${failedClips} clips in failed state`,
            detail: 'Run StorageIntegrityMonitor.sweepDriftedClips() to diagnose.',
            detectedAt: nowIso,
          });
        }
      } catch {}
    }
  }

  // ── Sync to DB or Memory ──────────────────────────────────────────────────
  const activeAlerts = shouldUseFirebasePrimary()
    ? syncAlertsInMemory(generatedAlerts)
    : await syncAlertsToDb(db.getSupabase(), generatedAlerts);

  const severityOrder: Record<string, number> = { error: 0, warning: 1, info: 2 };
  activeAlerts.sort((a: any, b: any) => severityOrder[a.severity] - severityOrder[b.severity]);

  res.json({
    version: 1,
    generatedAt: nowIso,
    serverTime: nowIso,
    commit: GIT_COMMIT,
    count: activeAlerts.length,
    alerts: activeAlerts,
  });
});

// POST /api/system/alerts/:id/acknowledge
router.post('/alerts/:id/acknowledge', adminAuth, async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const userId = (req as any).user?.id || 'admin';

  const ackInMemory = () => {
    const a = MEMORY_ALERTS.get(id);
    if (a) {
      MEMORY_ALERTS.set(id, { ...a, state: 'ACKNOWLEDGED', acknowledgedBy: userId });
    } else {
      MEMORY_ALERTS.set(id, { id, dbId: id, state: 'ACKNOWLEDGED', acknowledgedBy: userId });
    }
  };

  if (shouldUseFirebasePrimary()) {
    ackInMemory();
    return res.json({ success: true });
  }

  try {
    const supabase = db.getSupabase();
    const { error } = await supabase
      .from('system_alerts')
      .update({ state: 'ACKNOWLEDGED', acknowledged_by: userId, updated_at: new Date().toISOString() })
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true });
  } catch {
    ackInMemory();
    res.json({ success: true });
  }
});

// POST /api/system/alerts/:id/resolve
router.post('/alerts/:id/resolve', adminAuth, async (req: Request, res: Response) => {
  const id = req.params.id as string;

  const resolveInMemory = () => {
    const a = MEMORY_ALERTS.get(id);
    if (a) {
      MEMORY_ALERTS.set(id, { ...a, state: 'RESOLVED' });
    } else {
      MEMORY_ALERTS.set(id, { id, dbId: id, state: 'RESOLVED' });
    }
  };

  if (shouldUseFirebasePrimary()) {
    resolveInMemory();
    return res.json({ success: true });
  }

  try {
    const supabase = db.getSupabase();
    const { error } = await supabase
      .from('system_alerts')
      .update({ state: 'RESOLVED', resolved_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true });
  } catch {
    resolveInMemory();
    res.json({ success: true });
  }
});

function computeQueuePressureFromJobs(jobs: any[], now: number) {
  const statusList = ['queued', 'processing', 'rendering', 'uploading', 'completed', 'failed'];
  const countResults: Record<string, number> = {
    queued: 0,
    processing: 0,
    rendering: 0,
    uploading: 0,
    completed: 0,
    failed: 0,
  };

  for (const j of jobs) {
    if (j?.status && statusList.includes(j.status)) {
      countResults[j.status]++;
    }
  }

  const queuedJobs = jobs
    .filter((j: any) => j?.status === 'queued' && getJobCreatedAt(j))
    .sort((a: any, b: any) => new Date(getJobCreatedAt(a)!).getTime() - new Date(getJobCreatedAt(b)!).getTime());

  let avgWaitMs: number | null = null;
  if (queuedJobs.length > 0) {
    const totalWaitMs = queuedJobs.reduce((sum: number, j: any) => {
      return sum + Math.max(0, now - new Date(getJobCreatedAt(j)!).getTime());
    }, 0);
    avgWaitMs = Math.round(totalWaitMs / queuedJobs.length);
  }

  const since1hMs = now - 60 * 60 * 1000;
  const since24hMs = now - 24 * 60 * 60 * 1000;
  const completedLastHour = jobs.filter((j: any) =>
    j?.status === 'completed' && new Date(getJobUpdatedAt(j) || 0).getTime() >= since1hMs
  ).length;
  const completedLast24h = jobs.filter((j: any) =>
    j?.status === 'completed' && new Date(getJobUpdatedAt(j) || 0).getTime() >= since24hMs
  ).length;
  const oldestQueuedAt = queuedJobs.length > 0 ? getJobCreatedAt(queuedJobs[0]) : null;

  return {
    countResults,
    avgWaitMs,
    completedLastHour,
    completedLast24h,
    oldestQueuedAt,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/system/queue-pressure
// Real-time queue depth: per-status counts, avg wait, pipeline throughput.
// Polled every 10s. Uses lightweight COUNT queries — no analytics aggregation.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/queue-pressure', requireUserJWT, async (req: Request, res: Response) => {
  const now = Date.now();

  try {
    let countResults: Record<string, number> = {};
    let avgWaitMs: number | null = null;
    let completedLastHour = 0;
    let completedLast24h = 0;
    let oldestQueuedAt: string | null = null;

    if (shouldUseFirebasePrimary()) {
      const fbJobs = await firebaseDb.listAllJobs(500);
      ({
        countResults,
        avgWaitMs,
        completedLastHour,
        completedLast24h,
        oldestQueuedAt,
      } = computeQueuePressureFromJobs(fbJobs, now));
    } else {
      try {
        const supabase = db.getSupabase();
        const statusList = ['queued', 'processing', 'rendering', 'uploading', 'completed', 'failed'];

        await Promise.all(statusList.map(async (status) => {
          const { count, error } = await supabase
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('status', status);
          if (error) throw error;
          countResults[status] = count ?? 0;
        }));

        const { data: queuedJobs, error: queuedErr } = await supabase
          .from('jobs')
          .select('created_at')
          .eq('status', 'queued')
          .order('created_at', { ascending: true })
          .limit(50);

        if (queuedErr) throw queuedErr;

        if (queuedJobs && queuedJobs.length > 0) {
          const totalWaitMs = queuedJobs.reduce((sum: number, j: any) => {
            return sum + (now - new Date(j.created_at).getTime());
          }, 0);
          avgWaitMs = Math.round(totalWaitMs / queuedJobs.length);
        }

        const since1h = new Date(now - 60 * 60 * 1000).toISOString();
        const since24h = new Date(now - 24 * 60 * 60 * 1000).toISOString();

        const [r1h, r24h] = await Promise.all([
          supabase.from('jobs').select('*', { count: 'exact', head: true })
            .eq('status', 'completed').gte('updated_at', since1h),
          supabase.from('jobs').select('*', { count: 'exact', head: true })
            .eq('status', 'completed').gte('updated_at', since24h),
        ]);
        if (r1h.error) throw r1h.error;
        if (r24h.error) throw r24h.error;
        completedLastHour = r1h.count ?? 0;
        completedLast24h = r24h.count ?? 0;

        const { data: oldest, error: oldestErr } = await supabase
          .from('jobs')
          .select('created_at, video_url')
          .eq('status', 'queued')
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle();

        if (oldestErr && oldestErr.code !== 'PGRST116') throw oldestErr;
        oldestQueuedAt = oldest?.created_at ?? null;
      } catch (err: any) {
        console.warn('[SystemRoute]: Queue pressure Supabase query failed, falling back to Firebase:', err.message);
        const fbJobs = await firebaseDb.listAllJobs(500);
        ({
          countResults,
          avgWaitMs,
          completedLastHour,
          completedLast24h,
          oldestQueuedAt,
        } = computeQueuePressureFromJobs(fbJobs, now));
      }
    }

    const pressure = (countResults['queued'] ?? 0) + (countResults['processing'] ?? 0);
    const pressureLevel =
      pressure > 20 ? 'critical' :
      pressure > 10 ? 'high' :
      pressure > 3  ? 'normal' : 'low';

    res.json({
      version: 1,
      generatedAt: new Date().toISOString(),
      serverTime: new Date().toISOString(),
      commit: GIT_COMMIT,
      pressureLevel,
      counts: {
        queued:     countResults['queued']     ?? 0,
        processing: countResults['processing'] ?? 0,
        rendering:  countResults['rendering']  ?? 0,
        uploading:  countResults['uploading']  ?? 0,
        completed:  countResults['completed']  ?? 0,
        failed:     countResults['failed']     ?? 0,
      },
      avgWaitMs,
      throughput: {
        completedLastHour,
        completedLast24h,
        oldestQueuedAt,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
