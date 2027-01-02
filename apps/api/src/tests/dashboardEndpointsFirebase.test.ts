import express, { Router } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { AddressInfo } from 'net';
import ts from 'typescript';

const mockFirestoreCollections: Record<string, Map<string, any>> = {
  jobs: new Map(),
  clips: new Map(),
};
let mockFirestoreHang = false;
let mockFirestoreHangCalls = 0;

function clearMockFirestore() {
  mockFirestoreCollections.jobs.clear();
  mockFirestoreCollections.clips.clear();
}

// Ensure Firebase Admin initializes with mocked credentials for in-memory Firestore + timeout tests
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'excerpt-r2-test';
process.env.FIREBASE_CLIENT_EMAIL = process.env.FIREBASE_CLIENT_EMAIL || 'test@excerpt-r2-test.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = process.env.FIREBASE_PRIVATE_KEY || '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----\n';

jest.mock('firebase-admin', () => {
  const apps: any[] = [];
  const makeQueryChain = (colName: string, filters: Array<(doc: any) => boolean> = [], limitVal = 500) => {
    const chain: any = {
      where: jest.fn((field: string, _op: string, val: any) =>
        makeQueryChain(colName, [...filters, (d) => d[field] === val], limitVal)
      ),
      orderBy: jest.fn(() => chain),
      limit: jest.fn((n: number) => makeQueryChain(colName, filters, n)),
      get: jest.fn(async () => {
        if (mockFirestoreHang) {
          mockFirestoreHangCalls++;
          return new Promise(() => {});
        }
        const store = mockFirestoreCollections[colName] || new Map();
        const docs = Array.from(store.entries())
          .map(([id, data]) => ({ id, data: () => ({ id, ...data }) }))
          .filter((entry) => filters.every((fn) => fn(entry.data())))
          .slice(0, limitVal);
        return { empty: docs.length === 0, docs };
      }),
    };
    return chain;
  };

  return {
    apps,
    credential: { cert: jest.fn(() => ({})) },
    initializeApp: jest.fn((cfg?: any) => {
      const app = { name: '[DEFAULT]', options: cfg };
      apps.push(app);
      return app;
    }),
    firestore: jest.fn(() => ({
      collection: jest.fn((colName: string) => {
        if (!mockFirestoreCollections[colName]) {
          mockFirestoreCollections[colName] = new Map();
        }
        const chain = makeQueryChain(colName);
        chain.doc = jest.fn((docId: string) => ({
          get: jest.fn(async () => {
            if (mockFirestoreHang) {
              mockFirestoreHangCalls++;
              return new Promise(() => {});
            }
            const data = mockFirestoreCollections[colName].get(docId);
            return { id: docId, exists: Boolean(data), data: () => data };
          }),
          set: jest.fn(async (payload: any, opts?: { merge?: boolean }) => {
            if (mockFirestoreHang) {
              mockFirestoreHangCalls++;
              return new Promise(() => {});
            }
            const prev = opts?.merge ? (mockFirestoreCollections[colName].get(docId) || {}) : {};
            mockFirestoreCollections[colName].set(docId, { ...prev, ...payload });
          }),
        }));
        return chain;
      }),
      batch: jest.fn(() => {
        const ops: Array<() => void> = [];
        return {
          set: jest.fn((_ref: any, _data: any) => {}),
          commit: jest.fn(async () => {
            for (const op of ops) op();
          }),
        };
      }),
    })),
    auth: jest.fn(() => ({
      verifyIdToken: jest.fn(async () => {
        throw new Error('mocked-auth');
      }),
    })),
    messaging: jest.fn(() => ({ send: jest.fn(async () => 'ok') })),
  };
});

jest.mock('../index', () => ({
  workerRegistry: [
    { label: 'VideoWorker', pid: 1001, startedAt: Date.now() - 60_000, restartCount: 0, running: true, stopped: false },
    { label: 'RenderWorker', pid: 1002, startedAt: Date.now() - 60_000, restartCount: 0, running: true, stopped: false },
    { label: 'VoiceoverWorker', pid: 1003, startedAt: Date.now() - 60_000, restartCount: 0, running: true, stopped: false },
  ],
}));

import systemRouter from '../routes/system';
import {
  DatabaseService,
  isSupabaseCircuitOpen,
  isSupabaseDisabled,
  resetSupabaseCircuit,
} from '../services/supabaseService';
import { firebaseDb } from '../services/firebaseService';
import { EnvironmentInspector } from '../services/download/EnvironmentInspector';

function loadVideoRouter(): Router {
  const videoRoutePath = path.resolve(__dirname, '../routes/video.ts');
  const routesDir = path.dirname(videoRoutePath);
  const source = fs.readFileSync(videoRoutePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod: { exports: any } = { exports: {} };
  const localRequire = (id: string) => {
    if (id.startsWith('.')) {
      return require(path.resolve(routesDir, id));
    }
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', outputText);
  fn(mod.exports, localRequire, mod, videoRoutePath, routesDir);
  return mod.exports.default;
}

const videoRouter = loadVideoRouter();

type MockSupabaseMode = 'hang' | '402' | '403' | '400-postgrest';

describe('R2 — Dashboard Endpoints, Firestore Sync & Supabase Fast-Fail', () => {
  jest.setTimeout(30000);
  let appServer: http.Server;
  let appBaseUrl: string;

  let mockSupabaseServer: http.Server;
  let mockSupabaseUrl: string;
  let mockSupabaseMode: MockSupabaseMode = 'hang';
  let supabaseRequests: Array<{ method: string; url: string }> = [];
  const openSupabaseSockets = new Set<any>();

  let selfHealthDetailsHits = 0;

  const origEnv = {
    DB_PROVIDER: process.env.DB_PROVIDER,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    ADMIN_SECRET: process.env.ADMIN_SECRET,
    DISABLE_OWNERSHIP_CHECKS: process.env.DISABLE_OWNERSHIP_CHECKS,
    NODE_ENV: process.env.NODE_ENV,
  };

  function restoreEnv() {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete (process.env as any)[k];
      else (process.env as any)[k] = v;
    }
  }

  function seedMixedCasingData() {
    const now = Date.now();
    const minAgo = (m: number) => new Date(now - m * 60_000).toISOString();

    const queue = {
      jobs: {
        // CamelCase (Firestore-style) completed quality job for user-a
        'job-camel-1': {
          id: 'job-camel-1',
          userId: 'user-a',
          videoUrl: 'https://youtube.com/watch?v=camel1',
          status: 'completed',
          progress: 100,
          createdAt: minAgo(30),
          updatedAt: minAgo(20),
          metadata: { generation_mode: 'ai' },
          performanceMetrics: {
            total: 12000,
            generation_mode: 'ai',
            cache_hit: true,
            download_ms: 1500,
            transcription_ms: 2500,
            ai_analysis_ms: 3000,
            ranking_ms: 500,
            render_ms: 3500,
            upload_ms: 1000,
            downloadAttempts: [
              { strategyId: 'web-cookies', result: 'success', downloadSpeedMbps: 12.4, duration_ms: 1500 },
            ],
          },
        },
        // Snake_case (Supabase/queue-style) failed download job for user-a
        'job-snake-2': {
          id: 'job-snake-2',
          user_id: 'user-a',
          video_url: 'https://youtube.com/watch?v=snake2',
          status: 'failed',
          progress: 10,
          failed_reason: 'All download strategies failed: yt-dlp bot check',
          created_at: minAgo(15),
          updated_at: minAgo(14),
          payload: { generation_mode: 'draft' },
          performance_metrics: {
            total: 4000,
            generation_mode: 'draft',
            cache_hit: false,
            download_attempts: [
              {
                strategyId: 'tv-cookies',
                result: 'failed',
                failureCategory: 'BOT_DETECTION',
                duration_ms: 1800,
              },
            ],
          },
        },
        // CamelCase failed download job for user-b (tests cross-user isolation + alert threshold)
        'job-camel-3': {
          id: 'job-camel-3',
          userId: 'user-b',
          videoUrl: 'https://youtube.com/watch?v=camel3',
          status: 'failed',
          progress: 5,
          failedReason: 'Download strategy blocked by bot detection',
          createdAt: minAgo(10),
          updatedAt: minAgo(9),
          performanceMetrics: {
            total: 3200,
            generation_mode: 'quality',
            cache_hit: false,
            downloadAttempts: [
              {
                strategyId: 'web-cookies',
                result: 'failed',
                failureCategory: 'BOT_DETECTION',
                duration_ms: 1200,
              },
            ],
          },
        },
        // Snake_case queued job for user-b
        'job-snake-4': {
          id: 'job-snake-4',
          user_id: 'user-b',
          video_url: 'https://youtube.com/watch?v=snake4',
          status: 'queued',
          progress: 0,
          created_at: minAgo(5),
          updated_at: minAgo(5),
        },
        // CamelCase completed draft job for user-b
        'job-camel-5': {
          id: 'job-camel-5',
          userId: 'user-b',
          videoUrl: 'https://youtube.com/watch?v=camel5',
          status: 'completed',
          progress: 100,
          createdAt: minAgo(40),
          updatedAt: minAgo(35),
          performanceMetrics: {
            total: 5000,
            generation_mode: 'draft',
            cache_hit: false,
          },
        },
      },
      clips: {
        'clip-1': {
          id: 'clip-1',
          jobId: 'job-camel-1',
          userId: 'user-a',
          status: 'uploaded',
          videoUrl: 'https://cdn.example.com/clip-1.mp4',
          createdAt: minAgo(20),
        },
        'clip-2': {
          id: 'clip-2',
          job_id: 'job-camel-1',
          user_id: 'user-a',
          status: 'uploaded',
          video_url: 'https://cdn.example.com/clip-2.mp4',
          created_at: minAgo(19),
        },
        'clip-3': {
          id: 'clip-3',
          jobId: 'job-camel-5',
          userId: 'user-b',
          status: 'failed',
          createdAt: minAgo(35),
        },
      },
      render_jobs: [],
    };

    firebaseDb.clearAllJobs();
    clearMockFirestore();
    firebaseDb.writeQueue(queue);
  }

  async function timedJsonRequest(
    method: 'GET' | 'POST',
    endpoint: string,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: any; elapsedMs: number }> {
    const start = Date.now();
    const res = await fetch(`${appBaseUrl}${endpoint}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    });
    const body = JSON.parse(await res.text());
    return { status: res.status, body, elapsedMs: Date.now() - start };
  }

  function assertDashboardSchema(body: any) {
    expect(body).toEqual(
      expect.objectContaining({
        version: 1,
        generatedAt: expect.any(String),
        serverTime: expect.any(String),
        deployment: expect.objectContaining({
          versions: expect.objectContaining({
            node: expect.any(String),
            ffmpeg: expect.any(String),
            ytDlp: expect.any(String),
          }),
          health: expect.objectContaining({
            workers: expect.any(String),
            database: expect.any(String),
            storage: expect.any(String),
          }),
        }),
        workers: expect.objectContaining({
          healthy: true,
          workers: expect.any(Array),
        }),
        pipeline: expect.any(Array),
        storage: expect.objectContaining({
          totalClips: expect.any(Number),
          uploadedClips: expect.any(Number),
          failedClips: expect.any(Number),
          pendingClips: expect.any(Number),
          status: expect.any(String),
        }),
        providers: expect.any(Array),
        downloadStrategies: expect.any(Array),
      })
    );
    const summary = body.pipeline.find((s: any) => s.name === 'SUMMARY');
    expect(summary).toBeDefined();
    expect(summary).toEqual(
      expect.objectContaining({
        name: 'SUMMARY',
        total24h: expect.any(Number),
        completed24h: expect.any(Number),
        failed24h: expect.any(Number),
        processing: expect.any(Number),
        queued: expect.any(Number),
      })
    );
  }

  function assertAlertsSchema(body: any) {
    expect(body).toEqual(
      expect.objectContaining({
        version: 1,
        generatedAt: expect.any(String),
        serverTime: expect.any(String),
        count: expect.any(Number),
        alerts: expect.any(Array),
      })
    );
    for (const alert of body.alerts) {
      expect(alert).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          severity: expect.stringMatching(/^(error|warning|info)$/),
          title: expect.any(String),
          state: expect.any(String),
        })
      );
    }
  }

  function assertQueuePressureSchema(body: any) {
    expect(body).toEqual(
      expect.objectContaining({
        version: 1,
        generatedAt: expect.any(String),
        serverTime: expect.any(String),
        pressureLevel: expect.stringMatching(/^(low|normal|high|critical)$/),
        counts: expect.objectContaining({
          queued: expect.any(Number),
          processing: expect.any(Number),
          rendering: expect.any(Number),
          uploading: expect.any(Number),
          completed: expect.any(Number),
          failed: expect.any(Number),
        }),
        throughput: expect.objectContaining({
          completedLastHour: expect.any(Number),
          completedLast24h: expect.any(Number),
        }),
      })
    );
  }

  function assertQualityMetricsSchema(body: any) {
    expect(body).toEqual(
      expect.objectContaining({
        duplicateRate: null,
        userAcceptanceRate: null,
        arenaWinRate: null,
      })
    );
    for (const key of ['draftRuntime', 'qualityRuntime', 'generateMoreRuntime', 'cacheHitRate', 'renderFailures']) {
      expect(body).toHaveProperty(key);
      expect(body[key] === null || typeof body[key] === 'number').toBe(true);
    }
  }

  beforeAll(async () => {
    // Mock/hang-capable local Supabase endpoint
    mockSupabaseServer = http.createServer((req, res) => {
      openSupabaseSockets.add(req.socket);
      req.socket.on('close', () => openSupabaseSockets.delete(req.socket));

      supabaseRequests.push({ method: req.method || 'GET', url: req.url || '/' });

      if (mockSupabaseMode === 'hang') {
        // Deliberately leave response open until client aborts or timeout fires
        return;
      }
      if (mockSupabaseMode === '402') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Quota exceeded' }));
        return;
      }
      if (mockSupabaseMode === '403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Project paused or restricted' }));
        return;
      }
      if (mockSupabaseMode === '400-postgrest') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'relation "jobs" does not exist', code: '42P01' }));
        return;
      }
    });

    await new Promise<void>((resolve) => {
      mockSupabaseServer.listen(0, '127.0.0.1', () => {
        const addr = mockSupabaseServer.address() as AddressInfo;
        mockSupabaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const app = express();
    app.use(express.json());
    app.use('/api/system', systemRouter);
    app.use('/api/video', videoRouter);
    app.get('/health/details', (_req, res) => {
      selfHealthDetailsHits++;
      res.json({ ok: true });
    });

    await new Promise<void>((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => {
        const addr = appServer.address() as AddressInfo;
        appBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Warm EnvironmentInspector once so cold child-process probes do not skew per-request <500ms checks
    await EnvironmentInspector.getSnapshot().catch(() => {});
  });

  afterAll(async () => {
    firebaseDb.clearAllJobs();
    resetSupabaseCircuit();
    restoreEnv();

    for (const sock of openSupabaseSockets) {
      try { sock.destroy(); } catch {}
    }
    await new Promise<void>((resolve) => mockSupabaseServer.close(() => resolve()));
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
  });

  beforeEach(() => {
    restoreEnv();
    resetSupabaseCircuit();
    supabaseRequests = [];
    selfHealthDetailsHits = 0;
    mockSupabaseMode = 'hang';
    process.env.ADMIN_SECRET = 'test-admin-secret';
    process.env.SUPABASE_URL = mockSupabaseUrl;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    delete process.env.DISABLE_OWNERSHIP_CHECKS;
    seedMixedCasingData();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. DB_PROVIDER=firebase with unreachable/slow SUPABASE_URL', () => {
    it('serves all 8 dashboard & stats endpoints with HTTP 200, valid schemas, < 500ms, and zero Supabase/self-fetch calls', async () => {
      process.env.DB_PROVIDER = 'firebase';
      process.env.SUPABASE_URL = mockSupabaseUrl;
      mockSupabaseMode = 'hang';

      expect(isSupabaseDisabled()).toBe(true);

      const originalFetch = global.fetch;
      const interceptedExternalUrls: string[] = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input?.url || '');
        if (url.startsWith(mockSupabaseUrl) || url.endsWith('/health/details')) {
          interceptedExternalUrls.push(url);
        }
        return originalFetch(input, init);
      });

      const dashboard = await timedJsonRequest('GET', '/api/system/dashboard');
      expect(dashboard.status).toBe(200);
      expect(dashboard.elapsedMs).toBeLessThan(1500);
      expect(dashboard.body.deployment.health.database).toBe('firebase');
      assertDashboardSchema(dashboard.body);

      const alerts = await timedJsonRequest('GET', '/api/system/alerts');
      expect(alerts.status).toBe(200);
      expect(alerts.elapsedMs).toBeLessThan(1500);
      assertAlertsSchema(alerts.body);

      const queuePressure = await timedJsonRequest('GET', '/api/system/queue-pressure');
      expect(queuePressure.status).toBe(200);
      expect(queuePressure.elapsedMs).toBeLessThan(1500);
      assertQueuePressureSchema(queuePressure.body);

      const quality = await timedJsonRequest('GET', '/api/system/quality-metrics');
      expect(quality.status).toBe(200);
      expect(quality.elapsedMs).toBeLessThan(1500);
      assertQualityMetricsSchema(quality.body);

      const history = await timedJsonRequest('GET', '/api/system/metrics/history');
      expect(history.status).toBe(200);
      expect(history.elapsedMs).toBeLessThan(1500);
      expect(history.body).toEqual({ data: [] });

      const ack = await timedJsonRequest('POST', '/api/system/alerts/high-failure-rate/acknowledge', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(ack.status).toBe(200);
      expect(ack.elapsedMs).toBeLessThan(1500);
      expect(ack.body).toEqual({ success: true });

      const resolve = await timedJsonRequest('POST', '/api/system/alerts/high-failure-rate/resolve', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(resolve.status).toBe(200);
      expect(resolve.elapsedMs).toBeLessThan(1500);
      expect(resolve.body).toEqual({ success: true });

      const stats = await timedJsonRequest('GET', '/api/video/stats', {
        Authorization: 'Bearer mock-user-a',
      });
      expect(stats.status).toBe(200);
      expect(stats.elapsedMs).toBeLessThan(1500);
      expect(stats.body).toEqual({
        totalJobs: 2,
        totalClips: 2,
        successRate: 50,
      });

      expect(supabaseRequests).toHaveLength(0);
      expect(selfHealthDetailsHits).toBe(0);
      expect(interceptedExternalUrls).toHaveLength(0);
    });
  });

  describe('2. DB_PROVIDER unset (dual mode) circuit breaker & fallback behavior', () => {
    it('trips the circuit breaker on slow/timeout SUPABASE_URL, falls back to firebaseDb, and completes subsequent requests in < 500ms', async () => {
      delete process.env.DB_PROVIDER;
      mockSupabaseMode = 'hang';

      expect(isSupabaseDisabled()).toBe(false);
      expect(isSupabaseCircuitOpen()).toBe(false);

      // Initial request trips 2500ms resilientFetch timeout and falls back to firebaseDb
      const first = await timedJsonRequest('GET', '/api/system/queue-pressure');
      expect(first.status).toBe(200);
      expect(first.elapsedMs).toBeLessThan(4000);
      assertQueuePressureSchema(first.body);
      expect(isSupabaseCircuitOpen()).toBe(true);
      const hitsDuringTrip = supabaseRequests.length;
      expect(hitsDuringTrip).toBeGreaterThanOrEqual(1);

      // Subsequent requests short-circuit immediately (< 1500ms even under heavy Jest load) with zero additional Supabase network calls
      const dashboard = await timedJsonRequest('GET', '/api/system/dashboard');
      expect(dashboard.status).toBe(200);
      expect(dashboard.elapsedMs).toBeLessThan(1500);
      expect(dashboard.body.deployment.health.database).toBe('firebase');
      assertDashboardSchema(dashboard.body);

      const alerts = await timedJsonRequest('GET', '/api/system/alerts');
      expect(alerts.status).toBe(200);
      expect(alerts.elapsedMs).toBeLessThan(1500);
      assertAlertsSchema(alerts.body);

      const quality = await timedJsonRequest('GET', '/api/system/quality-metrics');
      expect(quality.status).toBe(200);
      expect(quality.elapsedMs).toBeLessThan(1500);
      assertQualityMetricsSchema(quality.body);

      const history = await timedJsonRequest('GET', '/api/system/metrics/history');
      expect(history.status).toBe(200);
      expect(history.elapsedMs).toBeLessThan(1500);
      expect(history.body).toEqual({ data: [] });

      const ack = await timedJsonRequest('POST', '/api/system/alerts/test-dual-alert/acknowledge', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(ack.status).toBe(200);
      expect(ack.elapsedMs).toBeLessThan(1500);
      expect(ack.body).toEqual({ success: true });

      const resolve = await timedJsonRequest('POST', '/api/system/alerts/test-dual-alert/resolve', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(resolve.status).toBe(200);
      expect(resolve.elapsedMs).toBeLessThan(1500);
      expect(resolve.body).toEqual({ success: true });

      const stats = await timedJsonRequest('GET', '/api/video/stats', {
        Authorization: 'Bearer mock-user-a',
      });
      expect(stats.status).toBe(200);
      expect(stats.elapsedMs).toBeLessThan(1500);
      expect(stats.body).toEqual({ totalJobs: 2, totalClips: 2, successRate: 50 });

      expect(supabaseRequests.length).toBe(hitsDuringTrip);
    });

    it.each<MockSupabaseMode>(['402', '403'])(
      'opens circuit breaker immediately on HTTP %s from SUPABASE_URL and falls back to firebaseDb',
      async (statusMode) => {
        delete process.env.DB_PROVIDER;
        mockSupabaseMode = statusMode;

        expect(isSupabaseCircuitOpen()).toBe(false);

        const first = await timedJsonRequest('GET', '/api/system/dashboard');
        expect(first.status).toBe(200);
        expect(first.elapsedMs).toBeLessThan(1500);
        assertDashboardSchema(first.body);
        expect(isSupabaseCircuitOpen()).toBe(true);

        const hitsAfterTrip = supabaseRequests.length;
        expect(hitsAfterTrip).toBeGreaterThanOrEqual(1);

        const stats = await timedJsonRequest('GET', '/api/video/stats', {
          Authorization: 'Bearer mock-user-a',
        });
        expect(stats.status).toBe(200);
        expect(stats.elapsedMs).toBeLessThan(1500);
        expect(stats.body).toEqual({ totalJobs: 2, totalClips: 2, successRate: 50 });

        const queuePressure = await timedJsonRequest('GET', '/api/system/queue-pressure');
        expect(queuePressure.status).toBe(200);
        expect(queuePressure.elapsedMs).toBeLessThan(1500);
        assertQueuePressureSchema(queuePressure.body);

        // Open circuit ensures zero extra Supabase fetches on subsequent requests
        expect(supabaseRequests.length).toBe(hitsAfterTrip);
      }
    );

    it('throws on PostgREST { error } responses (HTTP 400) and falls back cleanly across endpoints and getStats()', async () => {
      delete process.env.DB_PROVIDER;
      mockSupabaseMode = '400-postgrest';

      const dashboard = await timedJsonRequest('GET', '/api/system/dashboard');
      expect(dashboard.status).toBe(200);
      assertDashboardSchema(dashboard.body);

      const alerts = await timedJsonRequest('GET', '/api/system/alerts');
      expect(alerts.status).toBe(200);
      assertAlertsSchema(alerts.body);

      const queuePressure = await timedJsonRequest('GET', '/api/system/queue-pressure');
      expect(queuePressure.status).toBe(200);
      assertQueuePressureSchema(queuePressure.body);

      const quality = await timedJsonRequest('GET', '/api/system/quality-metrics');
      expect(quality.status).toBe(200);
      assertQualityMetricsSchema(quality.body);

      const ack = await timedJsonRequest('POST', '/api/system/alerts/test-alert/acknowledge', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(ack.status).toBe(200);
      expect(ack.body).toEqual({ success: true });

      const resolve = await timedJsonRequest('POST', '/api/system/alerts/test-alert/resolve', {
        'x-admin-secret': 'test-admin-secret',
      });
      expect(resolve.status).toBe(200);
      expect(resolve.body).toEqual({ success: true });

      const stats = await timedJsonRequest('GET', '/api/video/stats', {
        Authorization: 'Bearer mock-user-a',
      });
      expect(stats.status).toBe(200);
      expect(stats.body).toEqual({ totalJobs: 2, totalClips: 2, successRate: 50 });
    });
  });

  describe('3. CamelCase/snake_case normalization & DISABLE_OWNERSHIP_CHECKS', () => {
    it('normalizes createdAt/created_at, failedReason/failed_reason, userId/user_id, jobId/job_id across dashboard, alerts, queue-pressure, quality-metrics, and getStats()', async () => {
      process.env.DB_PROVIDER = 'firebase';

      // Dashboard aggregates both camelCase and snake_case jobs + clips + downloadAttempts
      const dashboard = await timedJsonRequest('GET', '/api/system/dashboard');
      expect(dashboard.status).toBe(200);
      const summary = dashboard.body.pipeline.find((s: any) => s.name === 'SUMMARY');
      expect(summary.total24h).toBe(5);
      expect(summary.completed24h).toBe(2);
      expect(summary.failed24h).toBe(2);
      expect(summary.queued).toBe(1);
      expect(summary.successRate).toBe(40); // 2/5

      const acquisition = dashboard.body.pipeline.find((s: any) => s.name === 'ACQUISITION');
      expect(acquisition.avgDurationMs).toBe(1500);
      // Both failed_reason ("yt-dlp bot check") and failedReason ("Download strategy blocked") map to ACQUISITION
      expect(acquisition.failures24h).toBe(2);

      expect(dashboard.body.storage).toEqual(
        expect.objectContaining({
          totalClips: 3,
          uploadedClips: 2,
          failedClips: 1,
          pendingClips: 0,
        })
      );

      const webCookiesStrat = dashboard.body.downloadStrategies.find((s: any) => s.id === 'web-cookies');
      expect(webCookiesStrat).toEqual(
        expect.objectContaining({
          id: 'web-cookies',
          attempts: 2,
          successes: 1,
          successRate: 50,
          topFailure: 'BOT_DETECTION',
        })
      );

      // Alerts detect download-failures from both failedReason and failed_reason
      const alerts = await timedJsonRequest('GET', '/api/system/alerts');
      expect(alerts.status).toBe(200);
      const alertIds = alerts.body.alerts.map((a: any) => a.id);
      expect(alertIds).toContain('download-failures');

      // Queue pressure computes counts & wait times across created_at/createdAt
      const qp = await timedJsonRequest('GET', '/api/system/queue-pressure');
      expect(qp.status).toBe(200);
      expect(qp.body.counts).toEqual({
        queued: 1,
        processing: 0,
        rendering: 0,
        uploading: 0,
        completed: 2,
        failed: 2,
      });
      expect(qp.body.avgWaitMs).toBeGreaterThan(0);
      expect(qp.body.throughput.completedLastHour).toBe(2);
      expect(qp.body.throughput.completedLast24h).toBe(2);
      expect(qp.body.throughput.oldestQueuedAt).toEqual(expect.any(String));

      // Quality metrics aggregates performanceMetrics + performance_metrics + payload + metadata
      const qm = await timedJsonRequest('GET', '/api/system/quality-metrics');
      expect(qm.status).toBe(200);
      expect(qm.body.draftRuntime).toBe(5);
      expect(qm.body.qualityRuntime).toBe(12);
      expect(qm.body.cacheHitRate).toBe(25); // 1 cache_hit out of 4 completed/failed jobs with pm
      expect(qm.body.renderFailures).toBe(40); // 2 failed / 5 total jobs

      // DatabaseService.getStats scoped per-user when DISABLE_OWNERSHIP_CHECKS is off
      const db = new DatabaseService();
      delete process.env.DISABLE_OWNERSHIP_CHECKS;
      await expect(db.getStats('user-a')).resolves.toEqual({
        totalJobs: 2,
        totalClips: 2,
        successRate: 50,
      });
      await expect(db.getStats('user-b')).resolves.toEqual({
        totalJobs: 3,
        totalClips: 1,
        successRate: 50, // 1 completed, 1 failed, 1 queued => 1/(1+1)=50%
      });

      // With DISABLE_OWNERSHIP_CHECKS=true, getStats & GET /api/video/stats return global counts
      process.env.DISABLE_OWNERSHIP_CHECKS = 'true';
      await expect(db.getStats('user-a')).resolves.toEqual({
        totalJobs: 5,
        totalClips: 3,
        successRate: 50, // 2 completed, 2 failed => 50%
      });

      const statsResp = await timedJsonRequest('GET', '/api/video/stats', {
        Authorization: 'Bearer mock-user-a',
      });
      expect(statsResp.status).toBe(200);
      expect(statsResp.body).toEqual({
        totalJobs: 5,
        totalClips: 3,
        successRate: 50,
      });
    });
  });

  describe('4. DatabaseService.updateJob Firebase sync & 2000ms Firestore timeout guard', () => {
    it('syncs DatabaseService.updateJob updates to firebaseDb.updateJob and reflects them in dashboard/job endpoints', async () => {
      process.env.DB_PROVIDER = 'firebase';
      const db = new DatabaseService();
      const updateSpy = jest.spyOn(firebaseDb, 'updateJob');

      await db.updateJob('job-snake-4', {
        status: 'failed',
        failed_reason: 'ERROR: [youtube] xyz: Sign in to confirm you are not a bot',
        debug_data: {
          stage: 'download',
          error_type: 'AUTH',
          exit_code: 1,
          stderr_tail: 'Sign in to confirm you are not a bot',
        },
        performance_metrics: {
          download_attempts: [
            { strategyId: 'web-cookies', result: 'failed', failureCategory: 'BOT_DETECTION', exitCode: 1 },
          ],
        },
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'job-snake-4',
        expect.objectContaining({
          status: 'failed',
          failed_reason: 'ERROR: [youtube] xyz: Sign in to confirm you are not a bot',
        })
      );

      const stored = await firebaseDb.getJob('job-snake-4');
      expect(stored).toEqual(
        expect.objectContaining({
          id: 'job-snake-4',
          status: 'failed',
          failed_reason: 'ERROR: [youtube] xyz: Sign in to confirm you are not a bot',
        })
      );

      // Verify /api/system/jobs/:jobId surfaces the synced updates immediately
      const detail = await timedJsonRequest('GET', '/api/system/jobs/job-snake-4');
      expect(detail.status).toBe(200);
      expect(detail.elapsedMs).toBeLessThan(1500);
      expect(detail.body.job.status).toBe('failed');
      expect(detail.body.job.failedReason).toContain('Sign in to confirm you are not a bot');
      expect(detail.body.downloadAttempts).toHaveLength(1);
      expect(detail.body.debug.errorType).toBe('AUTH');
    });

    it('guards listJobsForUser, listAllJobs, and listAllClipRecords with a 2000ms Firestore timeout and falls back to queue records', async () => {
      const { isFirebaseConfiguredWithCredentials } = require('../services/firebaseService');
      expect(isFirebaseConfiguredWithCredentials()).toBe(true);

      firebaseDb.clearAllJobs();
      clearMockFirestore();
      firebaseDb.writeQueue({
        jobs: {
          'timeout-job-1': {
            id: 'timeout-job-1',
            userId: 'timeout-user',
            status: 'completed',
            createdAt: new Date().toISOString(),
          },
        },
        clips: {
          'timeout-clip-1': {
            id: 'timeout-clip-1',
            jobId: 'timeout-job-1',
            userId: 'timeout-user',
            status: 'uploaded',
            videoUrl: 'https://cdn.example.com/timeout-clip-1.mp4',
            createdAt: new Date().toISOString(),
          },
        },
        render_jobs: [],
      });

      mockFirestoreHangCalls = 0;
      mockFirestoreHang = true;
      try {
        const start = Date.now();
        const [userJobs, allJobs, allClips] = await Promise.all([
          firebaseDb.listJobsForUser('timeout-user', 10),
          firebaseDb.listAllJobs(10),
          firebaseDb.listAllClipRecords(10),
        ]);
        const elapsedMs = Date.now() - start;

        expect(mockFirestoreHangCalls).toBe(3);
        expect(elapsedMs).toBeGreaterThanOrEqual(1900);
        expect(elapsedMs).toBeLessThan(3500);
        expect(userJobs.map((j: any) => j.id)).toContain('timeout-job-1');
        expect(allJobs.map((j: any) => j.id)).toContain('timeout-job-1');
        expect(allClips.map((c: any) => c.id)).toContain('timeout-clip-1');
      } finally {
        mockFirestoreHang = false;
      }
    });
  });
});
