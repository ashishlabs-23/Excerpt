import fs from 'fs';
import os from 'os';
import path from 'path';
import { firebaseDb } from '../services/firebaseService';
import { DatabaseService } from '../services/supabaseService';
import { VideoProcessor } from '../services/videoProcessor';
import { storageCapacityManager } from '../services/StorageCapacityManager';
import { JobFinalizerService } from '../services/render/JobFinalizerService';
import { SourceArtifactManager } from '../services/storage/SourceArtifactManager';
import * as ensureSourceVideoModule from '../services/download/ensureSourceVideo';
import {
  isUnrecoverableCorruptMediaError,
  processRenderJob,
} from '../workers/renderWorker';

describe('M3 Corrupt Source Media Retry Cap & Local Cache Invalidation', () => {
  const originalQueuePath = process.env.ACTIVE_QUEUE_PATH;
  const createdPaths: string[] = [];
  let tempRoot: string;
  let tempQueueFile: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-m3-corrupt-'));
    tempQueueFile = path.join(tempRoot, 'active_queue.json');
    process.env.ACTIVE_QUEUE_PATH = tempQueueFile;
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
    for (const p of createdPaths.splice(0)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('firebaseDb.claimRenderJob attempt_count tracking', () => {
    it('increments attempt_count (1 -> 2 -> 3) across repeated claims and requeues', async () => {
      const jobId = `job_claim_${Date.now()}`;
      const renderJobId = `rj_claim_${Date.now()}`;

      await firebaseDb.createJob({
        id: jobId,
        status: 'waiting_render',
        userId: '00000000-0000-0000-0000-000000000000',
      } as any);

      firebaseDb.createRenderJob({
        id: renderJobId,
        job_id: jobId,
        clip_id: `clip_${jobId}`,
        status: 'pending',
        payload: {},
      });

      const first = firebaseDb.claimRenderJob('worker-1');
      expect(first).not.toBeNull();
      expect(first.attempt_count).toBe(1);

      firebaseDb.updateRenderJob(renderJobId, { status: 'retrying', locked_by: null });
      const second = firebaseDb.claimRenderJob('worker-1');
      expect(second).not.toBeNull();
      expect(second.attempt_count).toBe(2);

      firebaseDb.updateRenderJob(renderJobId, { status: 'retrying', locked_by: null });
      const third = firebaseDb.claimRenderJob('worker-1');
      expect(third).not.toBeNull();
      expect(third.attempt_count).toBe(3);
    });
  });

  describe('isUnrecoverableCorruptMediaError', () => {
    it.each([
      'ffmpeg exited with 1: Sample size 123456 is too large',
      'Invalid data found when processing input',
      '[mov,mp4,m4a,3gp,3g2,mj2] moov atom not found',
      'EBML header parsing failed',
      'error reading header',
    ])('returns true for corrupt media signature: %s', (message) => {
      expect(isUnrecoverableCorruptMediaError(message)).toBe(true);
    });

    it.each([
      'connect ETIMEDOUT 10.0.0.1:443',
      'Storage capacity unavailable: CRITICAL_PRESSURE',
      'HTTP Error 429 rate limit exceeded',
    ])('returns false for transient error: %s', (message) => {
      expect(isUnrecoverableCorruptMediaError(message)).toBe(false);
    });
  });

  describe('processRenderJob corrupt media fast-fail and retry cap', () => {
    function setupRenderJobMocks(
      localInputPath: string,
      ffmpegError: Error
    ) {
      const deadLetterInsert = jest.fn().mockResolvedValue({ data: null, error: null });
      const upsert = jest.fn().mockResolvedValue({ data: null, error: null });

      jest.spyOn(storageCapacityManager, 'requestReservation').mockResolvedValue({
        canProceed: true,
        reservationId: 'res-m3-test',
      } as any);
      jest.spyOn(storageCapacityManager, 'releaseReservation').mockResolvedValue(undefined);

      jest.spyOn(ensureSourceVideoModule, 'ensureSourceVideo').mockResolvedValue({
        videoPath: localInputPath,
        telemetry: {
          strategy: 'local_cache',
          downloaded: false,
          durationMs: 1,
        },
      });

      jest.spyOn(DatabaseService.prototype, 'getRenderCache').mockResolvedValue(null);
      jest.spyOn(DatabaseService.prototype, 'updateClipStatus').mockResolvedValue(undefined as any);
      const updateRenderJobSpy = jest
        .spyOn(DatabaseService.prototype, 'updateRenderJob')
        .mockResolvedValue(undefined as any);
      const fanInSpy = jest
        .spyOn(DatabaseService.prototype, 'checkAndFinalizeRenderFanIn')
        .mockResolvedValue({
          status: 'ready_for_delivery_validation',
          claimed: true,
          terminal_count: 1,
          expected_jobs: 1,
        });
      jest
        .spyOn(DatabaseService.prototype, 'logProductionFailure')
        .mockResolvedValue(undefined as any);
      jest.spyOn(DatabaseService.prototype, 'getSupabase').mockReturnValue({
        from: jest.fn((table: string) => {
          if (table === 'render_dead_letters') {
            return { insert: deadLetterInsert };
          }
          return { upsert };
        }),
      } as any);

      const finalizeSpy = jest
        .spyOn(JobFinalizerService, 'finalizeJob')
        .mockResolvedValue(undefined as any);

      jest
        .spyOn(VideoProcessor.prototype, 'renderSinglePassClip')
        .mockRejectedValue(ffmpegError);

      return { deadLetterInsert, updateRenderJobSpy, fanInSpy, finalizeSpy };
    }

    function seedLocalCacheFiles(jobId: string, contentHash: string, videoUrl: string) {
      const jobTempDir = path.join(process.cwd(), 'temp', jobId);
      const hashCacheDir = path.resolve(process.cwd(), 'temp', 'cache', contentHash);
      const urlKey = new VideoProcessor().getCacheKey(videoUrl);
      const urlCacheDir = path.resolve(process.cwd(), 'temp', 'cache', urlKey);

      createdPaths.push(jobTempDir, hashCacheDir, urlCacheDir);
      fs.mkdirSync(jobTempDir, { recursive: true });
      fs.mkdirSync(hashCacheDir, { recursive: true });
      fs.mkdirSync(urlCacheDir, { recursive: true });

      const jobInputPath = path.join(jobTempDir, 'input.mp4');
      const hashCacheInput = path.join(hashCacheDir, 'input.mp4');
      const urlCacheInput = path.join(urlCacheDir, 'input.mp4');

      fs.writeFileSync(jobInputPath, Buffer.from('corrupt-job-input'));
      fs.writeFileSync(hashCacheInput, Buffer.from('corrupt-hash-cache'));
      fs.writeFileSync(urlCacheInput, Buffer.from('corrupt-url-cache'));

      return { jobInputPath, hashCacheInput, urlCacheInput };
    }

    it('fast-fails corrupt source media at attempt_count=1, invalidates local_cache, dead-letters, and finalizes fan-in', async () => {
      const jobId = `job_corrupt_${Date.now()}`;
      const contentHash = `m3corrupthash_${Date.now()}`;
      const videoUrl = `https://www.youtube.com/watch?v=corrupt_${Date.now()}`;
      const { jobInputPath, hashCacheInput, urlCacheInput } = seedLocalCacheFiles(
        jobId,
        contentHash,
        videoUrl
      );

      const { deadLetterInsert, updateRenderJobSpy, fanInSpy, finalizeSpy } =
        setupRenderJobMocks(
          jobInputPath,
          new Error('FFmpeg error: Sample size 987654321 is too large / Invalid data found')
        );

      await processRenderJob({
        id: `rj_${jobId}`,
        job_id: jobId,
        clip_id: `clip_${jobId}`,
        attempt_count: 1,
        payload: {
          clipStart: 0,
          clipEnd: 20,
          clipWords: [],
          captionPolicy: { required: false, allowUncaptionedFallback: true },
          contentHash,
          videoUrl,
          aspectRatio: '9:16',
        },
      });

      expect(fs.existsSync(jobInputPath)).toBe(false);
      expect(fs.existsSync(hashCacheInput)).toBe(false);
      expect(fs.existsSync(urlCacheInput)).toBe(false);

      expect(deadLetterInsert).toHaveBeenCalledTimes(1);
      expect(updateRenderJobSpy).toHaveBeenCalledWith(
        `rj_${jobId}`,
        expect.objectContaining({ status: 'failed' })
      );
      expect(updateRenderJobSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'retrying' })
      );
      expect(fanInSpy).toHaveBeenCalledWith(jobId);
      expect(finalizeSpy).toHaveBeenCalledTimes(1);
    });

    it('marks transient error as retrying at attempt_count=1 while preserving local cache', async () => {
      const jobId = `job_transient1_${Date.now()}`;
      const contentHash = `m3transient1_${Date.now()}`;
      const videoUrl = `https://www.youtube.com/watch?v=transient1_${Date.now()}`;
      const { jobInputPath, hashCacheInput } = seedLocalCacheFiles(
        jobId,
        contentHash,
        videoUrl
      );

      const { deadLetterInsert, updateRenderJobSpy, fanInSpy } = setupRenderJobMocks(
        jobInputPath,
        new Error('connect ETIMEDOUT while uploading')
      );

      await processRenderJob({
        id: `rj_${jobId}`,
        job_id: jobId,
        clip_id: `clip_${jobId}`,
        attempt_count: 1,
        payload: {
          clipStart: 0,
          clipEnd: 20,
          clipWords: [],
          captionPolicy: { required: false, allowUncaptionedFallback: true },
          contentHash,
          videoUrl,
          aspectRatio: '9:16',
        },
      });

      expect(fs.existsSync(jobInputPath)).toBe(true);
      expect(fs.existsSync(hashCacheInput)).toBe(true);
      expect(deadLetterInsert).not.toHaveBeenCalled();
      expect(updateRenderJobSpy).toHaveBeenCalledWith(
        `rj_${jobId}`,
        expect.objectContaining({ status: 'retrying', locked_by: null })
      );
      expect(fanInSpy).not.toHaveBeenCalled();
    });

    it('dead-letters and marks failed when transient error reaches attempt_count=3', async () => {
      const jobId = `job_transient3_${Date.now()}`;
      const contentHash = `m3transient3_${Date.now()}`;
      const videoUrl = `https://www.youtube.com/watch?v=transient3_${Date.now()}`;
      const { jobInputPath } = seedLocalCacheFiles(jobId, contentHash, videoUrl);

      const { deadLetterInsert, updateRenderJobSpy, fanInSpy, finalizeSpy } =
        setupRenderJobMocks(jobInputPath, new Error('connect ETIMEDOUT'));

      await processRenderJob({
        id: `rj_${jobId}`,
        job_id: jobId,
        clip_id: `clip_${jobId}`,
        attempt_count: 3,
        payload: {
          clipStart: 0,
          clipEnd: 20,
          clipWords: [],
          captionPolicy: { required: false, allowUncaptionedFallback: true },
          contentHash,
          videoUrl,
          aspectRatio: '9:16',
        },
      });

      expect(deadLetterInsert).toHaveBeenCalledTimes(1);
      expect(updateRenderJobSpy).toHaveBeenCalledWith(
        `rj_${jobId}`,
        expect.objectContaining({ status: 'failed' })
      );
      expect(fanInSpy).toHaveBeenCalledWith(jobId);
      expect(finalizeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('ensureSourceVideo corrupt cache eviction', () => {
    it('evicts corrupt tempDir/input.mp4 before falling back to object storage', async () => {
      const jobId = `job_evict_local_${Date.now()}`;
      const contentHash = `evicthash_${Date.now()}`;
      const jobTempDir = path.join(tempRoot, jobId);
      fs.mkdirSync(jobTempDir, { recursive: true });
      const corruptLocalPath = path.join(jobTempDir, 'input.mp4');
      fs.writeFileSync(corruptLocalPath, Buffer.from('corrupt-local-mp4'));

      let localExistedDuringStorageFetch = true;
      const mockManager = {
        validateSourceFile: jest
          .fn()
          .mockRejectedValue(new Error('Invalid data found when processing input')),
        getManifest: jest.fn().mockResolvedValue(null),
        acquireLocalSource: jest.fn(async () => {
          localExistedDuringStorageFetch = fs.existsSync(corruptLocalPath);
          const recovered = path.join(jobTempDir, 'input.mp4');
          fs.writeFileSync(recovered, Buffer.from('valid-storage-mp4'));
          return { localPath: recovered, cacheHit: false };
        }),
      };
      jest
        .spyOn(SourceArtifactManager, 'getInstance')
        .mockReturnValue(mockManager as any);

      const res = await ensureSourceVideoModule.ensureSourceVideo(
        jobId,
        `sources/${contentHash}/source.mp4`,
        jobTempDir,
        contentHash
      );

      expect(localExistedDuringStorageFetch).toBe(false);
      expect(res.telemetry.strategy).toBe('storage_artifact');
      expect(res.videoPath).toBe(corruptLocalPath);
    });

    it('evicts corrupt temp/cache/<contentHash>/source.mp4 when validateSourceFile fails', async () => {
      const jobId = `job_evict_cache_${Date.now()}`;
      const contentHash = `evictcache_${Date.now()}`;
      const jobTempDir = path.join(tempRoot, jobId);
      const cacheDir = path.resolve(process.cwd(), 'temp/cache', contentHash);
      createdPaths.push(cacheDir);
      fs.mkdirSync(cacheDir, { recursive: true });

      const corruptCacheSource = path.join(cacheDir, 'source.mp4');
      fs.writeFileSync(corruptCacheSource, Buffer.from('corrupt-cache-source'));

      const mockManager = {
        validateSourceFile: jest
          .fn()
          .mockRejectedValue(new Error('Sample size 500000 is too large')),
        getManifest: jest.fn().mockResolvedValue(null),
        acquireLocalSource: jest
          .fn()
          .mockRejectedValue(new Error('Object storage offline')),
      };
      jest
        .spyOn(SourceArtifactManager, 'getInstance')
        .mockReturnValue(mockManager as any);

      await expect(
        ensureSourceVideoModule.ensureSourceVideo(
          jobId,
          `sources/${contentHash}/source.mp4`,
          jobTempDir,
          contentHash
        )
      ).rejects.toThrow(/Source media missing/i);

      expect(fs.existsSync(corruptCacheSource)).toBe(false);
    });
  });
});
