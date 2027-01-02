import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { installConsoleLogger } from './services/logger';

// Load .env from project root — single smart load
const envPaths = [
  path.join(process.cwd(), '.env'),
  path.join(process.cwd(), '../../.env'),
];
const envPath = envPaths.find(p => fs.existsSync(p));
if (envPath) {
  dotenv.config({ path: envPath });
  console.log(`[Config]: Loaded .env from ${envPath}`);
} else {
  dotenv.config();
  console.warn('[Config]: No .env file found, using process env');
}

// Render Secret Files mount at /etc/secrets/<name> and are not auto-loaded into process.env
const loadedSecretDiag: Array<{ file: string; parsed: number; err: string | null }> = [];
if (fs.existsSync('/etc/secrets')) {
  const secretEnvFiles = fs
    .readdirSync('/etc/secrets')
    .filter((f) => f === '.env' || f.endsWith('.env'))
    .sort((a, b) => (a === '.env' ? 1 : b === '.env' ? -1 : a.localeCompare(b)));
  for (const file of secretEnvFiles) {
    const fullPath = path.join('/etc/secrets', file);
    const result = dotenv.config({ path: fullPath, override: true });
    const parsedKeys = result.parsed ? Object.keys(result.parsed) : [];
    loadedSecretDiag.push({ file, parsed: parsedKeys.length, err: result.error ? result.error.message : null });
    const groqHash = process.env.GROQ_API_KEY
      ? require('crypto').createHash('sha256').update(process.env.GROQ_API_KEY).digest('hex').slice(0, 8)
      : 'none';
    console.log(
      `[Config]: Loaded Render Secret File ${fullPath} ` +
      `(parsed=${parsedKeys.length}, err=${result.error ? result.error.message : 'none'}, ` +
      `DB_PROVIDER=${process.env.DB_PROVIDER || 'UNSET'}, ` +
      `hasFirebaseKey=${Boolean(process.env.FIREBASE_PRIVATE_KEY)}, ` +
      `groqFp=${groqHash}, groqLen=${(process.env.GROQ_API_KEY || '').length})`
    );
  }
}

installConsoleLogger();

// YTDLP_COOKIES_B64 is optional; when set, cookieHelper.ts decodes it for yt-dlp fallback downloads.

import videoRoutes from './routes/video';
import voiceoverRoutes from './routes/voiceover';
import systemRoutes from './routes/system';
import diagnosticsRoutes from './routes/diagnostics';
import tournamentRoutes from './routes/tournament';
import peakcutRoutes from './routes/peakcut';
import arenaRoutes from './routes/arena';
import telemetryRoutes from './routes/telemetry';
import { requestLogger } from './middleware/logging';
import { validateSystemOrExit } from './validation/systemValidator';
import http from 'http';
import { spawn, ChildProcess } from 'child_process';
import { WebSocketService } from './services/WebSocketService';
import { ZombieSweeperService } from './services/ZombieSweeperService';

// ─── Worker Manager ──────────────────────────────────────────────────────────
// Spawns workers as isolated child processes AFTER Express is ready.
//
// Features:
//   • Workers only start once Express is listening (clean startup logs).
//   • Each worker has a distinct log prefix for easy debugging in Render logs.
//   • Crash-loop detection: stops restarting after 5 crashes within 2 minutes.
//   • Graceful shutdown: SIGTERM/SIGINT propagates to all children before exit.
// ─────────────────────────────────────────────────────────────────────────────

const CRASH_LOOP_WINDOW_MS = 2 * 60 * 1000; // 2 minutes
const CRASH_LOOP_MAX = 5;                    // max crashes before giving up

interface WorkerState {
  label:        string;
  child:        ChildProcess | null;
  pid:          number | null;
  startedAt:    number | null;
  restartCount: number;
  running:      boolean;
  stopped:      boolean; // crash-loop disabled
}

export const workerRegistry: WorkerState[] = [];

interface WorkerLaunchTarget {
  command: string;
  args: string[];
  options?: { shell?: boolean };
  scriptPath: string;
  isTypeScript: boolean;
}

function resolveWorkerScript(workerKey: string): { scriptPath: string; isTypeScript: boolean } {
  const baseName = path.basename(workerKey, path.extname(workerKey));
  const isTsDev = __filename.endsWith('.ts') || !!process.env.TSX || process.env.NODE_ENV === 'development';

  const tsCandidates = [
    path.resolve(__dirname, 'workers', `${baseName}.ts`),
    path.resolve(process.cwd(), 'src/workers', `${baseName}.ts`),
    path.resolve(process.cwd(), 'apps/api/src/workers', `${baseName}.ts`),
    path.resolve(__dirname, '../../src/workers', `${baseName}.ts`),
    path.resolve(__dirname, '../../../src/workers', `${baseName}.ts`),
  ];

  const jsCandidates = [
    path.resolve(__dirname, 'workers', `${baseName}.js`),
    path.resolve(__dirname, 'src/workers', `${baseName}.js`),
    path.resolve(process.cwd(), 'dist/src/workers', `${baseName}.js`),
    path.resolve(process.cwd(), 'dist/workers', `${baseName}.js`),
    path.resolve(process.cwd(), 'apps/api/dist/src/workers', `${baseName}.js`),
    path.resolve(process.cwd(), 'apps/api/dist/workers', `${baseName}.js`),
  ];

  if (isTsDev) {
    const foundTs = tsCandidates.find(p => fs.existsSync(p));
    if (foundTs) return { scriptPath: foundTs, isTypeScript: true };
  }

  const foundJs = jsCandidates.find(p => fs.existsSync(p));
  if (foundJs) return { scriptPath: foundJs, isTypeScript: false };

  const fallbackTs = tsCandidates.find(p => fs.existsSync(p));
  if (fallbackTs) return { scriptPath: fallbackTs, isTypeScript: true };

  if (fs.existsSync(workerKey)) {
    return { scriptPath: workerKey, isTypeScript: workerKey.endsWith('.ts') };
  }

  return {
    scriptPath: isTsDev ? tsCandidates[0] : jsCandidates[0],
    isTypeScript: isTsDev,
  };
}

function getWorkerLaunchTarget(workerKey: string): WorkerLaunchTarget {
  const { scriptPath, isTypeScript } = resolveWorkerScript(workerKey);

  if (!isTypeScript) {
    return {
      command: process.execPath,
      args: [scriptPath],
      scriptPath,
      isTypeScript: false,
    };
  }

  // 1. Check tools/tsx.js wrapper in repository root
  const toolsTsxCandidates = [
    path.resolve(__dirname, '../../../tools/tsx.js'),
    path.resolve(__dirname, '../../tools/tsx.js'),
    path.resolve(process.cwd(), 'tools/tsx.js'),
    path.resolve(process.cwd(), '../../tools/tsx.js'),
  ];
  const foundToolsTsx = toolsTsxCandidates.find(p => fs.existsSync(p));
  if (foundToolsTsx) {
    return {
      command: process.execPath,
      args: [foundToolsTsx, scriptPath],
      scriptPath,
      isTypeScript: true,
    };
  }

  // 2. Direct tsx CLI
  const cacheDir = process.env.EXCERPT_CACHE_DIR;
  const candidateCli = [
    ...(cacheDir ? [path.join(cacheDir, 'node_modules/tsx/dist/cli.mjs')] : []),
    path.resolve(__dirname, '../node_modules/tsx/dist/cli.mjs'),
    path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    path.resolve(process.cwd(), 'apps/api/node_modules/tsx/dist/cli.mjs'),
    path.resolve(process.cwd(), '../../node_modules/tsx/dist/cli.mjs'),
  ];
  const foundCli = candidateCli.find(c => fs.existsSync(c));
  if (foundCli) {
    return {
      command: process.execPath,
      args: [foundCli, scriptPath],
      scriptPath,
      isTypeScript: true,
    };
  }

  const isWin = process.platform === 'win32';
  return {
    command: isWin ? 'npx.cmd' : 'npx',
    args: ['tsx', scriptPath],
    options: isWin ? { shell: true } : undefined,
    scriptPath,
    isTypeScript: true,
  };
}

function spawnWorker(scriptOrWorkerKey: string, label: string): void {
  const crashTimestamps: number[] = [];

  // Register in the worker registry so /health/workers can expose status
  const state: WorkerState = {
    label, child: null, pid: null, startedAt: null,
    restartCount: 0, running: false, stopped: false,
  };
  workerRegistry.push(state);

  const launch = () => {
    if (state.stopped) return;

    const target = getWorkerLaunchTarget(scriptOrWorkerKey);
    console.log(`[WorkerManager]: ▶ Starting [${label}] via ${target.isTypeScript ? 'TypeScript (tsx)' : 'Node.js'} -> ${target.scriptPath}`);

    const cacheDir = process.env.EXCERPT_CACHE_DIR;
    const nodePathCandidates = [
      ...(cacheDir ? [path.join(cacheDir, 'node_modules')] : []),
      path.resolve(__dirname, '../node_modules'),
      path.resolve(__dirname, '../../node_modules'),
      path.resolve(__dirname, '../../../node_modules'),
      path.resolve(process.cwd(), 'node_modules'),
      path.resolve(process.cwd(), 'apps/api/node_modules'),
      path.resolve(process.cwd(), '../../node_modules'),
      process.env.NODE_PATH || '',
    ].filter(p => p && fs.existsSync(p));

    const env = {
      ...process.env,
      NODE_PATH: Array.from(new Set(nodePathCandidates)).join(path.delimiter),
    };

    const child = spawn(target.command, target.args, {
      env,
      stdio: 'inherit',
      ...(target.options || {}),
    });

    state.child     = child;
    state.pid       = child.pid ?? null;
    state.startedAt = Date.now();
    state.running   = true;

    child.on('exit', (code, signal) => {
      state.running = false;
      state.child   = null;
      state.pid     = null;

      if (code === 0 || signal === 'SIGTERM') {
        console.log(`[WorkerManager]: [${label}] exited cleanly (code=${code}).`);
        return;
      }

      console.error(`[WorkerManager]: [${label}] crashed (code=${code}, signal=${signal}).`);
      state.restartCount++;

      // Record crash timestamp and prune those outside the window
      const now = Date.now();
      crashTimestamps.push(now);
      const recent = crashTimestamps.filter(t => now - t < CRASH_LOOP_WINDOW_MS);
      crashTimestamps.length = 0;
      crashTimestamps.push(...recent);

      if (crashTimestamps.length >= CRASH_LOOP_MAX) {
        state.stopped = true;
        console.error(
          `[WorkerManager]: ⛔ WORKER_DISABLED ` +
          `worker=${label} reason=CrashLoop ` +
          `restartCount=${state.restartCount} ` +
          `window=${CRASH_LOOP_WINDOW_MS / 1000}s — API will continue running.`
        );
        return;
      }

      const delay = Math.min(3000 * Math.pow(2, crashTimestamps.length - 1), 30000);
      console.warn(`[WorkerManager]: [${label}] restarting in ${delay}ms (crash ${crashTimestamps.length}/${CRASH_LOOP_MAX})...`);
      setTimeout(launch, delay);
    });

    child.on('error', (err) => {
      console.error(`[WorkerManager]: Failed to start [${label}]:`, err.message);
      state.running = false;
    });
  };

  launch();
}

/**
 * Graceful shutdown — kill all worker children before the main process exits.
 * Called on SIGTERM (Render deploys) and SIGINT (ctrl+c locally).
 */
function setupGracefulShutdown(): void {
  const shutdown = (signal: string) => {
    const running = workerRegistry.filter(w => w.running);
    console.log(`[WorkerManager]: Received ${signal}. Shutting down ${running.length} worker(s)...`);
    for (const w of workerRegistry) {
      if (w.child) {
        // Send SIGTERM to let workers cancel gracefully (e.g. abort ffmpeg)
        try { w.child.kill('SIGTERM'); } catch (_) { /* already dead */ }
      }
    }
    // Give workers 25s to clean up (Render allows 30s before SIGKILL)
    setTimeout(() => {
      console.log(`[WorkerManager]: Forced exit after 25s timeout.`);
      process.exit(0);
    }, 25000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  // Catch unhandled errors so they don't instantly blow up without cleanup
  process.on('uncaughtException', (err) => {
    console.error(`[WorkerManager]: Uncaught Exception:`, err);
    shutdown('uncaughtException');
  });
  
  process.on('unhandledRejection', (reason, promise) => {
    console.error(`[WorkerManager]: Unhandled Rejection at:`, promise, `reason:`, reason);
    // Don't necessarily shutdown on rejection unless strict, but log it heavily
  });
}

// ─────────────────────────────────────────────────────────────────────────────

async function bootstrap() {
  // 1. Run strict system validations before anything starts
  await validateSystemOrExit();

  // 2. Initialize Zombie Sweeper (cleans stale locked jobs from previous deploys)
  const zombieSweeper = new ZombieSweeperService();
  zombieSweeper.start();

  const app = express();

  app.set('trust proxy', true);
  const PORT = process.env.PORT === '3000' ? 8010 : (process.env.PORT || 8010);
  const rawCorsOrigin = process.env.CORS_ORIGIN || process.env.NEXT_PUBLIC_APP_URL;
  const envOrigins = rawCorsOrigin
    ? rawCorsOrigin.split(',').map((o) => o.trim()).filter(Boolean)
    : [];
  const defaultProdOrigins = [
    'https://excerpt-d0ab8.web.app',
    'https://excerpt-d0ab8.firebaseapp.com',
  ];
  const corsOrigin: boolean | string[] =
    process.env.NODE_ENV === 'production'
      ? Array.from(new Set([...envOrigins, ...defaultProdOrigins]))
      : (envOrigins.length ? envOrigins : true);

  // Middleware
  app.use(helmet({ crossOriginResourcePolicy: false }));
  app.use(compression());
  app.use(cors({ origin: corsOrigin, exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type'] }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(requestLogger);
  const tempCandidates = [
    process.env.EXCERPT_TEMP_DIR,
    path.resolve(process.cwd(), 'temp'),
    path.resolve(process.cwd(), '../../temp'),
    path.resolve(__dirname, '../../../temp'),
    path.resolve(__dirname, '../../../../temp'),
  ].filter(Boolean) as string[];
  const rootTempDir = tempCandidates.find(d => fs.existsSync(d)) || path.resolve(process.cwd(), 'temp');
  const jobsCandidates = [
    path.join(rootTempDir, 'jobs'),
    path.resolve(process.cwd(), 'temp/jobs'),
    path.resolve(process.cwd(), '../../temp/jobs'),
  ];
  const rootJobsDir = jobsCandidates.find(d => fs.existsSync(d)) || path.join(rootTempDir, 'jobs');
  if (process.env.NODE_ENV === 'development' && process.env.ALLOW_DEV_STATIC_MEDIA === 'true') {
    app.use('/temp', express.static(rootTempDir));
    app.use('/jobs', express.static(rootJobsDir));
  }

  // Routes
  app.use('/api/video', videoRoutes);
  app.use('/api/voiceover', voiceoverRoutes);
  app.use('/api/system', systemRoutes);
  app.use('/api/diagnostics', diagnosticsRoutes);
  app.use('/api/tournament', tournamentRoutes);
  app.use('/api/peakcut', peakcutRoutes);
  app.use('/api/system/arena', arenaRoutes);
  app.use('/api/telemetry', telemetryRoutes);

  // Startup Version Metadata
  const buildTime = new Date().toISOString();
  let currentCommit = process.env.RENDER_GIT_COMMIT || process.env.COMMIT_SHA || 'unknown';
  
  try {
    if (currentCommit === 'unknown') {
      const { execSync } = require('child_process');
      currentCommit = execSync('git rev-parse --short HEAD', { encoding: 'utf-8' }).trim();
    }
  } catch (e) {
    // ignore
  }

  // Health Check - Fast
  // Root route so hitting the API domain directly doesn't return 404 Cannot GET /
  app.get('/', (_req: express.Request, res: express.Response) => {
    res.status(200).json({
      service: 'excerpt-api',
      status: 'ok',
      app: 'https://excerpt-d0ab8.web.app',
      health: '/health/details',
    });
  });

  app.get('/health', (req: express.Request, res: express.Response) => {
    res.status(200).send('alive');
  });

  // Health Details
  app.get('/health/details', async (req: express.Request, res: express.Response) => {
    let envSnapshot: any = {};
    try {
      const { EnvironmentInspector } = require('./services/download/EnvironmentInspector');
      envSnapshot = await EnvironmentInspector.getSnapshot();
    } catch (e) {
      envSnapshot = { error: 'Failed to load environment snapshot' };
    }

    const workers = workerRegistry.map(w => ({ running: w.running, stopped: w.stopped }));
    const workersHealthy = workers.length > 0 && workers.every(w => w.running);

    // Real database connectivity probe (short-circuited when Firebase primary / Supabase disabled or circuit open)
    let databaseStatus: 'connected' | 'firebase' | 'local_fallback' | 'degraded' = 'degraded';
    try {
      const { DatabaseService, isSupabaseDisabled, isSupabaseCircuitOpen } = require('./services/supabaseService');
      if (isSupabaseDisabled() || isSupabaseCircuitOpen()) {
        databaseStatus = 'firebase';
      } else {
        const db = new DatabaseService();
        const supaUrl = process.env.SUPABASE_URL;
        const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
        if (supaUrl && supaKey) {
          const { error } = await db.getSupabase().from('jobs').select('id', { count: 'exact', head: true }).limit(1);
          databaseStatus = error ? 'local_fallback' : 'connected';
        } else {
          databaseStatus = 'local_fallback';
        }
      }
    } catch {
      databaseStatus = 'local_fallback';
    }

    // Real storage status probe
    let storageStatus: 'connected' | 'local_disk' | 'error' = 'local_disk';
    try {
      const b2Configured = Boolean(
        (process.env.B2_KEY_ID || process.env.B2_APPLICATION_KEY_ID) &&
        process.env.B2_APPLICATION_KEY &&
        process.env.B2_BUCKET_NAME
      );
      if (b2Configured) {
        storageStatus = 'connected';
      } else {
        storageStatus = 'local_disk';
      }
    } catch {
      storageStatus = 'error';
    }

    res.status(200).json({
      environment: process.env.NODE_ENV || 'development',
      branch: process.env.RENDER_GIT_BRANCH || 'master',
      commit: currentCommit,
      buildTime: buildTime,
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      schemaVersion: 'v6.3',
      versions: {
        node: process.version,
        ffmpeg: envSnapshot.ffmpegVersion || 'unknown',
        ytDlp: envSnapshot.ytDlpVersion || 'unknown',
        workerVersion: 'Gen-4',
        downloadEngineVersion: '2.0.0'
      },
      health: {
        workers: workersHealthy ? 'healthy' : 'degraded',
        database: databaseStatus,
        redis: 'not_configured',
        storage: storageStatus,
        retention: (() => {
          try {
            const { RetentionService } = require('./services/RetentionService');
            return RetentionService.getLatestTelemetry() || 'idle';
          } catch {
            return null;
          }
        })()
      },
      config: {
        secretFiles: loadedSecretDiag,
        dbProvider: process.env.DB_PROVIDER || 'UNSET',
        hasFirebaseKey: Boolean(process.env.FIREBASE_PRIVATE_KEY),
        groqLen: (process.env.GROQ_API_KEY || '').length,
        groqFp: process.env.GROQ_API_KEY
          ? require('crypto').createHash('sha256').update(process.env.GROQ_API_KEY).digest('hex').slice(0, 8)
          : 'none',
      }
    });
  });

  // Worker health — shows live status of all pipeline workers
  app.get('/health/workers', (req: express.Request, res: express.Response) => {
    const now = Date.now();
    const workers = workerRegistry.map(w => ({
      name:         w.label,
      pid:          w.pid,
      running:      w.running,
      stopped:      w.stopped,
      restarts:     w.restartCount,
      uptimeSeconds: w.startedAt && w.running ? Math.floor((now - w.startedAt) / 1000) : null,
    }));
    const allHealthy = workers.length > 0 && workers.every(w => w.running);
    res.status(allHealthy ? 200 : 207).json({ healthy: allHealthy, workers });
  });

  // Retention Service Health & Telemetry
  app.get('/health/retention', (req: express.Request, res: express.Response) => {
    try {
      const { RetentionService } = require('./services/RetentionService');
      const telemetry = RetentionService.getLatestTelemetry();
      res.status(200).json({
        status: 'ok',
        retentionPolicyHours: Number(process.env.RETENTION_HOURS || 24),
        latestTelemetry: telemetry,
      });
    } catch (err: any) {
      const msg = process.env.NODE_ENV === 'production' ? 'Internal server error' : (err?.message || 'Internal server error');
      res.status(500).json({ status: 'error', error: msg });
    }
  });

  // Download Engine
  app.get('/health/download', async (req: express.Request, res: express.Response) => {
    let envSnapshot: any = {};
    try {
      const { EnvironmentInspector } = require('./services/download/EnvironmentInspector');
      envSnapshot = await EnvironmentInspector.getSnapshot();
    } catch (e) {}

    res.status(200).json({
      downloadEngineVersion: '2.0.0',
      strategies: ['web', 'tv', 'ios', 'android'],
      ytDlp: envSnapshot.ytDlpVersion || 'unknown',
      ffmpeg: envSnapshot.ffmpegVersion || 'unknown'
    });
  });

  // Error Handling
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('[API Error]:', err);
    const status = err.status || 500;
    const isProd = process.env.NODE_ENV === 'production';
    res.status(status).json({
      error: isProd && status >= 500 ? 'Internal Server Error' : (err.message || 'Internal Server Error'),
    });
  });

  const server = http.createServer(app);
  WebSocketService.getInstance().init(server);

  // 3. Start listening — workers only spawn AFTER Express is confirmed ready.
  //    This ensures clean startup logs and avoids race conditions with Supabase/B2 init.
  server.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`[Server]: Excerpt API is running on 0.0.0.0:${PORT} (DB_PROVIDER=${process.env.DB_PROVIDER || 'dual (firebase+supabase)'})`);

    // Register graceful shutdown handler (propagates SIGTERM to all children)
    setupGracefulShutdown();

    // Control worker lifecycle: supports dedicated worker vs API-only topologies.
    // If SPAWN_WORKERS is explicitly provided, respect it; otherwise default to true.
    const shouldSpawnWorkers = process.env.SPAWN_WORKERS !== undefined
      ? (process.env.SPAWN_WORKERS === 'true' || process.env.SPAWN_WORKERS === '1')
      : true;

    if (shouldSpawnWorkers) {
      spawnWorker('videoWorker',     'VideoWorker');
      spawnWorker('renderWorker',    'RenderWorker');
      const shouldSpawnVoiceover = process.env.SPAWN_VOICEOVER_WORKER !== undefined
        ? (process.env.SPAWN_VOICEOVER_WORKER === 'true' || process.env.SPAWN_VOICEOVER_WORKER === '1')
        : !process.env.RENDER;
      if (shouldSpawnVoiceover) {
        spawnWorker('voiceoverWorker', 'VoiceoverWorker');
      } else {
        console.log('[WorkerManager]: Skipping [VoiceoverWorker] to conserve RAM (SPAWN_VOICEOVER_WORKER=false).');
      }
    } else {
      console.log('[WorkerManager]: Internal worker spawn disabled (running in API-only mode).');
    }
  });
}

bootstrap().catch((err) => {
  console.error('[Startup]: Failed to bootstrap application:', err);
  process.exit(1);
});
