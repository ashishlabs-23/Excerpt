import express, { Router } from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { ClipRerenderService } from '../services/render/ClipRerenderService';
import { computeRenderCacheKey, type RenderCacheKeyInput } from '../services/render/renderCacheKey';
import { CaptionService } from '../services/captionService';
import { firebaseDb } from '../services/firebaseService';
import { DatabaseService } from '../services/supabaseService';
import { StorageService } from '../services/storageService';
import { VideoProcessor } from '../services/videoProcessor';
import {
  StorageCapacityManager,
  storageCapacityManager,
} from '../services/StorageCapacityManager';
import * as ensureSourceVideoModule from '../services/download/ensureSourceVideo';
import { processRenderJob } from '../workers/renderWorker';

function loadVideoRouterWithStubs(
  clipFetcher: jest.Mock,
  enqueueRerenderMock: jest.Mock
): Router {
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

  const noop = (_req: any, _res: any, next: any) => next();
  const stubs: Record<string, any> = {
    '../services/queueService': { queueService: {} },
    '../services/supabaseService': {
      DatabaseService: jest.fn().mockImplementation(() => ({})),
      supabase: {},
    },
    '../services/firebaseService': {
      firebaseDb: {},
      initFirebaseAdmin: jest.fn(),
      getFirebaseAuthAdmin: jest.fn(),
    },
    '../services/repositories/ClipRepository': {
      clipRepository: { getClip: (...args: any[]) => clipFetcher(...args) },
    },
    '../services/repositories/JobRepository': { jobRepository: {} },
    '../services/videoProcessor': {
      VideoProcessor: jest.fn().mockImplementation(() => ({})),
    },
    '../services/captionService': {
      CaptionService: jest.fn().mockImplementation(() => ({})),
    },
    '../services/storageService': {
      StorageService: {
        getInstance: () => ({}),
      },
    },
    '../services/urlSafety': {
      assertSafeRemoteVideoUrl: jest.fn(),
      fetchSecurely: jest.fn(),
    },
    '../middleware/security': {
      jobSubmissionRateLimit: noop,
      metadataLookupRateLimit: noop,
      requireJobSubmissionAuth: noop,
    },
    '../middleware/firebaseAuth': {
      requireUserJWT: (req: any, _res: any, next: any) => {
        req.user = { id: 'owner-1' };
        next();
      },
    },
    '../middleware/adminAuth': { adminAuth: noop },
    '../middleware/concurrentJobCap': { concurrentJobCap: noop },
    '../middleware/validateVideoUrl': { validateVideoUrlMiddleware: noop },
    '../validation/fileValidation': { verifyUploadedMedia: jest.fn() },
    '../services/intelligence/SocialMetadataGenerator': {
      SocialMetadataGenerator: { generateBundle: jest.fn() },
    },
    '../services/render/ClipRerenderService': {
      ClipRerenderService: jest.fn().mockImplementation(() => ({
        enqueueRerender: (...args: any[]) => enqueueRerenderMock(...args),
      })),
    },
  };

  const mod: { exports: any } = { exports: {} };
  const localRequire = (id: string) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) {
      return stubs[id];
    }
    if (id.startsWith('.')) {
      return require(path.resolve(routesDir, id));
    }
    return require(id);
  };
  const fn = new Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    outputText
  );
  fn(mod.exports, localRequire, mod, videoRoutePath, routesDir);
  return mod.exports.default;
}

describe('M6 Rerender Safety Switches & Payload Normalization', () => {
  const originalQueuePath = process.env.ACTIVE_QUEUE_PATH;
  const tempPathsToClean: string[] = [];
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-m6-rerender-'));
    process.env.ACTIVE_QUEUE_PATH = path.join(tempRoot, 'active_queue.json');
    firebaseDb.clearAllJobs();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    firebaseDb.clearAllJobs();
    if (originalQueuePath === undefined) {
      delete process.env.ACTIVE_QUEUE_PATH;
    } else {
      process.env.ACTIVE_QUEUE_PATH = originalQueuePath;
    }
    for (const p of tempPathsToClean.splice(0)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('1. POST /api/video/clips/:clipId/rerender route forwarding', () => {
    let server: http.Server;
    let baseUrl: string;
    const clipFetcher = jest.fn();
    const enqueueRerenderMock = jest.fn();

    beforeAll(async () => {
      const router = loadVideoRouterWithStubs(clipFetcher, enqueueRerenderMock);
      const app = express();
      app.use(express.json());
      app.use('/api/video', router);
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      clipFetcher.mockReset().mockResolvedValue({
        id: 'clip-m6-1',
        job_id: 'job-m6-1',
        user_id: 'owner-1',
        start_time: 10,
        end_time: 30,
        metadata: {},
      });
      enqueueRerenderMock.mockReset().mockResolvedValue({
        renderJobId: 'rj-m6-1',
        clipId: 'clip-m6-1',
        jobId: 'job-m6-1',
        formatProfileId: '1080-1920',
        usedCachedPerception: false,
        perceptionKey: null,
      });
    });

    it('forwards boolean enableVoiceDenoise, enableMicroSfx, and censorProfanity to ClipRerenderService', async () => {
      const resp = await fetch(`${baseUrl}/api/video/clips/clip-m6-1/rerender`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enableVoiceDenoise: true,
          enableMicroSfx: false,
          censorProfanity: true,
        }),
      });

      expect(resp.status).toBe(202);
      expect(enqueueRerenderMock).toHaveBeenCalledTimes(1);
      const [, reqArg] = enqueueRerenderMock.mock.calls[0];
      expect(reqArg).toMatchObject({
        clipId: 'clip-m6-1',
        userId: 'owner-1',
        enableVoiceDenoise: true,
        enableMicroSfx: false,
        censorProfanity: true,
      });
    });

    it('omits safety switches (leaves undefined) when omitted or non-boolean', async () => {
      const resp = await fetch(`${baseUrl}/api/video/clips/clip-m6-1/rerender`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enableVoiceDenoise: 'true',
          enableMicroSfx: 1,
          aspectRatio: '9:16',
        }),
      });

      expect(resp.status).toBe(202);
      expect(enqueueRerenderMock).toHaveBeenCalledTimes(1);
      const [, reqArg] = enqueueRerenderMock.mock.calls[0];
      expect(reqArg.enableVoiceDenoise).toBeUndefined();
      expect(reqArg.enableMicroSfx).toBeUndefined();
      expect(reqArg.censorProfanity).toBeUndefined();
    });
  });

  describe('2. ClipRerenderService.enqueueRerender payload, wordsAreAbsolute & local queue fallback', () => {
    it('sets wordsAreAbsolute=true for persisted clip.metadata.words, omits when captionWords supplied, and keeps queue.render_jobs an Array on local fallback', async () => {
      const storage = StorageService.getInstance();
      jest.spyOn(storage, 'checkObjectExists').mockResolvedValue(false);

      const service = new ClipRerenderService();
      (service as any).db = {
        getSupabase: () => ({
          from: () => ({
            insert: jest.fn().mockRejectedValue(new Error('Supabase offline')),
          }),
        }),
      };

      const persistedWords = [
        { word: 'damn', start: 10.2, end: 10.6 },
        { word: 'nice', start: 10.7, end: 11.1 },
      ];

      await service.enqueueRerender(
        {
          id: 'clip-persisted',
          job_id: 'job-rerender-local',
          start_time: 10,
          end_time: 25,
          metadata: { words: persistedWords },
        },
        {
          clipId: 'clip-persisted',
          userId: 'owner-1',
          enableVoiceDenoise: true,
          enableMicroSfx: true,
          censorProfanity: true,
        }
      );

      let queue = firebaseDb.readQueue();
      expect(Array.isArray(queue.render_jobs)).toBe(true);
      expect(queue.render_jobs).toHaveLength(1);
      expect(queue.render_jobs[0].payload).toMatchObject({
        clipId: 'clip-persisted',
        enableVoiceDenoise: true,
        enableMicroSfx: true,
        censorProfanity: true,
        wordsAreAbsolute: true,
        words: persistedWords,
      });

      const customWords = [{ word: 'hello', start: 0.1, end: 0.5 }];
      await service.enqueueRerender(
        {
          id: 'clip-custom',
          job_id: 'job-rerender-local',
          start_time: 10,
          end_time: 25,
          metadata: { words: persistedWords },
        },
        {
          clipId: 'clip-custom',
          userId: 'owner-1',
          captionWords: customWords,
        }
      );

      queue = firebaseDb.readQueue();
      expect(Array.isArray(queue.render_jobs)).toBe(true);
      expect(queue.render_jobs).toHaveLength(2);
      expect(queue.render_jobs[1].payload.words).toEqual(customWords);
      expect(queue.render_jobs[1].payload.wordsAreAbsolute).toBeUndefined();
      expect(queue.render_jobs[1].payload.enableVoiceDenoise).toBeUndefined();
      expect(queue.render_jobs[1].payload.enableMicroSfx).toBeUndefined();
      expect(queue.render_jobs[1].payload.censorProfanity).toBeUndefined();
    });
  });

  describe('3. computeRenderCacheKey MD5 determinism & switch differentiation', () => {
    const baselineInput: RenderCacheKeyInput = {
      urlToHash: 'https://example.com/video.mp4',
      clipStart: 10,
      clipEnd: 30,
      cropPlan: { mode: 'dynamic' },
      aspectRatio: '9:16',
      framingMode: 'smart_crop',
      captionStyle: 'submagic',
      captionWords: [{ word: 'hello', start: 10.1, end: 10.4 }],
      generationMode: 'quality',
      hookText: 'Watch this!',
    };

    it('matches baseline MD5 when censorProfanity and enableMicroSfx are omitted or false, and differentiates when true', () => {
      const baseHash = computeRenderCacheKey(baselineInput);
      expect(
        computeRenderCacheKey({
          ...baselineInput,
          censorProfanity: false,
          enableMicroSfx: false,
        })
      ).toBe(baseHash);

      const censoredHash = computeRenderCacheKey({
        ...baselineInput,
        censorProfanity: true,
      });
      const sfxHash = computeRenderCacheKey({
        ...baselineInput,
        enableMicroSfx: true,
      });
      const bothHash = computeRenderCacheKey({
        ...baselineInput,
        censorProfanity: true,
        enableMicroSfx: true,
      });

      expect(censoredHash).not.toBe(baseHash);
      expect(sfxHash).not.toBe(baseHash);
      expect(bothHash).not.toBe(censoredHash);
      expect(bothHash).not.toBe(sfxHash);
    });
  });

  describe('4. renderWorker.processRenderJob ClipRerenderService payload & censorProfanity wiring', () => {
    it('normalizes startSec/endSec/words/captionStyle and passes censorProfanity: true to CaptionService.generateASS', async () => {
      const jobId = `job_m6_worker_${Date.now()}`;
      const jobTempDir = path.join(process.cwd(), 'temp', jobId);
      tempPathsToClean.push(jobTempDir);
      fs.mkdirSync(jobTempDir, { recursive: true });
      const localInput = path.join(jobTempDir, 'input.mp4');
      fs.writeFileSync(localInput, Buffer.from('mock-video'));

      const estimateSpy = jest.spyOn(StorageCapacityManager, 'estimateRenderBytes');
      jest.spyOn(storageCapacityManager, 'requestReservation').mockResolvedValue({
        canProceed: true,
        reservationId: 'res-m6-worker',
      } as any);
      jest.spyOn(storageCapacityManager, 'releaseReservation').mockResolvedValue(undefined);
      jest.spyOn(ensureSourceVideoModule, 'ensureSourceVideo').mockResolvedValue({
        videoPath: localInput,
        telemetry: { strategy: 'local_cache', downloaded: false, durationMs: 1 },
      });
      jest.spyOn(DatabaseService.prototype, 'getRenderCache').mockResolvedValue(null);
      jest.spyOn(DatabaseService.prototype, 'updateClipStatus').mockResolvedValue(undefined as any);
      jest.spyOn(DatabaseService.prototype, 'updateRenderJob').mockResolvedValue(undefined as any);
      jest.spyOn(DatabaseService.prototype, 'logProductionFailure').mockResolvedValue(undefined as any);
      jest.spyOn(DatabaseService.prototype, 'getSupabase').mockReturnValue({
        from: jest.fn(() => ({
          upsert: jest.fn().mockResolvedValue({ data: null, error: null }),
        })),
      } as any);

      const generateAssSpy = jest
        .spyOn(CaptionService.prototype, 'generateASS')
        .mockImplementation((_words, assPath) => {
          fs.writeFileSync(assPath, '[Script Info]\nTitle: Test\n');
        });

      const renderPassSpy = jest
        .spyOn(VideoProcessor.prototype, 'renderSinglePassClip')
        .mockRejectedValue(new Error('STOP_AFTER_CAPTION_VERIFICATION'));

      await processRenderJob({
        id: `rj_${jobId}`,
        job_id: jobId,
        clip_id: `clip_${jobId}`,
        attempt_count: 1,
        payload: {
          startSec: 10,
          endSec: 30,
          words: [
            { word: 'what', start: 10.2, end: 10.6 },
            { word: 'shit', start: 11.0, end: 11.5 },
          ],
          wordsAreAbsolute: true,
          captionStyle: 'minimal',
          censorProfanity: true,
          enableVoiceDenoise: true,
          enableMicroSfx: true,
          aspectRatio: '9:16',
          framingMode: 'smart_crop',
        },
      });

      expect(estimateSpy).toHaveBeenCalledWith(20, expect.any(String));
      expect(generateAssSpy).toHaveBeenCalledTimes(1);
      const [relWords, , preset, durationSec, options] = generateAssSpy.mock.calls[0];
      expect(preset).toBe('minimal');
      expect(durationSec).toBe(20);
      expect(relWords.map((w: any) => w.word)).toEqual(['what', 'shit']);
      expect(options).toMatchObject({
        censorProfanity: true,
      });

      expect(renderPassSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          start: 10,
          duration: 20,
          enableVoiceDenoise: true,
          enableMicroSfx: true,
        })
      );
    });
  });
});
