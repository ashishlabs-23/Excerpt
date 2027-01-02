import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ErrorCategory, PipelineError, PipelineErrorCode } from '@excerpt/clipping-core';
import * as cookieHelper from '../../lib/cookieHelper';
import { DownloadIntelligenceEngine } from '../../services/download/DownloadEngine';
import { FailureClassifier } from '../../services/download/FailureClassifier';
import { YouTubeAcquisitionAdapter } from '../../services/download/YouTubeAcquisitionAdapter';
import { FailureCategory } from '../../services/download/types';
import * as urlSafety from '../../services/urlSafety';

jest.mock('../../services/analysis_cache_service', () => ({
  AnalysisCacheService: {
    getInstance: () => ({}),
  },
}));

describe('R1 — YouTube Download Fast-Fail & Failure Diagnostics', () => {
  jest.setTimeout(60000);
  let tempDir: string;

  const origEnv = {
    YTDLP_COOKIES_B64: process.env.YTDLP_COOKIES_B64,
    YOUTUBE_COOKIES: process.env.YOUTUBE_COOKIES,
    COOKIES_CONTENT: process.env.COOKIES_CONTENT,
    DB_PROVIDER: process.env.DB_PROVIDER,
    SUPABASE_URL: process.env.SUPABASE_URL,
  };

  function restoreEnv() {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete (process.env as any)[k];
      else (process.env as any)[k] = v;
    }
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-r1-fastfail-'));
    restoreEnv();
    delete process.env.YTDLP_COOKIES_B64;
    delete process.env.YOUTUBE_COOKIES;
    delete process.env.COOKIES_CONTENT;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  describe('1. FailureClassifier matrix', () => {
    const cases: Array<[string, number | undefined, FailureCategory]> = [
      ['ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot', undefined, 'BOT_DETECTION'],
      ["ERROR: [youtube] abc: Sign in to confirm you're not a bot", undefined, 'BOT_DETECTION'],
      ['Cookies are no longer valid', undefined, 'BOT_DETECTION'],
      ['HTTP Error 403: Forbidden', 403, 'BOT_DETECTION'],
      ['PO Token required for client extraction', undefined, 'PO_TOKEN_REQUIRED'],
      ['missing po_token / visitorData invalid', undefined, 'PO_TOKEN_REQUIRED'],
      ['Proof of origin check failed', undefined, 'PO_TOKEN_REQUIRED'],
      ['GDS token required', undefined, 'PO_TOKEN_REQUIRED'],
      ['ERROR: [youtube] priv: This video is private', undefined, 'PRIVATE_VIDEO'],
      ['ERROR: [youtube] unavail: Video unavailable', undefined, 'PRIVATE_VIDEO'],
      ['This video has been removed by the uploader', undefined, 'PRIVATE_VIDEO'],
      ['The account associated with this video has been terminated', undefined, 'PRIVATE_VIDEO'],
      ['Join this channel to get access to members-only content', undefined, 'PRIVATE_VIDEO'],
      ['Premieres in 3 hours', undefined, 'PRIVATE_VIDEO'],
      ['Upstream error', 410, 'PRIVATE_VIDEO'],
      ['Not found', 404, 'PRIVATE_VIDEO'],
      ['Bad request', 400, 'PRIVATE_VIDEO'],
      ['Video unavailable in your country', undefined, 'REGIONAL_BLOCK'],
      ['This stream is geo-restricted', undefined, 'REGIONAL_BLOCK'],
      ['The uploader has not made this video available in your country', undefined, 'REGIONAL_BLOCK'],
      ['ERROR: Requested format is not available', undefined, 'FORMAT_UNAVAILABLE'],
      ['ERROR: No video formats found', undefined, 'FORMAT_UNAVAILABLE'],
      ['Login required to view', undefined, 'LOGIN_REQUIRED'],
      ['Sign in to verify your age (age-restricted)', undefined, 'LOGIN_REQUIRED'],
      ['HTTP Error 429: Too Many Requests', 429, 'HTTP_429'],
    ];

    it.each(cases)('classifies %p (status=%p) as %s', (msg, status, expected) => {
      expect(FailureClassifier.classify(msg, status)).toBe(expected);
    });

    it('isFastFailCategory respects deterministic categories and hasCookies', () => {
      for (const cat of ['PRIVATE_VIDEO', 'REGIONAL_BLOCK', 'PO_TOKEN_REQUIRED', 'FORMAT_UNAVAILABLE'] as FailureCategory[]) {
        expect(FailureClassifier.isFastFailCategory(cat, false)).toBe(true);
        expect(FailureClassifier.isFastFailCategory(cat, true)).toBe(true);
      }
      expect(FailureClassifier.isFastFailCategory('BOT_DETECTION', false)).toBe(true);
      expect(FailureClassifier.isFastFailCategory('BOT_DETECTION', true)).toBe(false);
      expect(FailureClassifier.isFastFailCategory('LOGIN_REQUIRED', false)).toBe(true);
      expect(FailureClassifier.isFastFailCategory('LOGIN_REQUIRED', true)).toBe(false);
      expect(FailureClassifier.isFastFailCategory('HTTP_429', false)).toBe(false);
      expect(FailureClassifier.isFastFailCategory('NETWORK', true)).toBe(false);
    });

    it('prioritizes explicit ERROR: lines over earlier WARNING:/[debug] PO-token hints', () => {
      const botAfterPoWarning = [
        'WARNING: [youtube] No PO Token provided for client android; visitorData fallback may be required',
        '[debug] po_token hint from extractor',
        'ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot',
      ].join('\n');
      expect(FailureClassifier.classify(botAfterPoWarning)).toBe('BOT_DETECTION');

      const formatAfterPoWarning = [
        'WARNING: [youtube] GVS PO Token missing for web_safari',
        'ERROR: Requested format is not available',
      ].join('\n');
      expect(FailureClassifier.classify(formatAfterPoWarning)).toBe('FORMAT_UNAVAILABLE');
    });
  });

  describe('2. DownloadIntelligenceEngine.executeDownload fast-fail, cookie ordering & deadline', () => {
    const BOT_STDERR =
      '[debug] Command-line config: ...\nERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot';

    function mockEnvForDownload(cookiePath: string | null) {
      jest.spyOn(urlSafety, 'assertSafeRemoteVideoUrl').mockResolvedValue('https://www.youtube.com/watch?v=GJZKGnyRVkI');
      jest.spyOn(cookieHelper, 'withYtDlpCookies').mockImplementation(async (fn) => fn(cookiePath));
      const { EnvironmentInspector } = require('../../services/download/EnvironmentInspector');
      jest.spyOn(EnvironmentInspector, 'getSnapshot').mockResolvedValue({
        ytDlpVersion: '2025.03.31',
        ffmpegVersion: '8.1',
        pythonVersion: 'Python 3.13.0',
        nodeVersion: process.version,
        os: process.platform,
        arch: process.arch,
        cpu: 'test',
        memory: '16GB',
        timezone: 'UTC',
      });
    }

    it('fast-fails immediately without cookies when runStrategy hits bot detection (does not run 13 strategies or cookie strategies)', async () => {
      mockEnvForDownload(null);
      const engine = new DownloadIntelligenceEngine();
      jest.spyOn(engine, 'probeDuration').mockResolvedValue(null);

      const attemptedStrategies: string[] = [];
      const runStrategySpy = jest.spyOn(engine as any, 'runStrategy').mockImplementation(async (strategy: any) => {
        attemptedStrategies.push(strategy.id);
        const err = new Error(BOT_STDERR);
        (err as any).stderr = BOT_STDERR;
        (err as any).exitCode = 1;
        (err as any).command = ['yt-dlp', '--verbose', 'https://www.youtube.com/watch?v=GJZKGnyRVkI'];
        throw err;
      });

      const outPath = path.join(tempDir, 'input.mp4');
      const start = Date.now();
      let caught: any;
      try {
        await engine.executeDownload('https://www.youtube.com/watch?v=GJZKGnyRVkI', outPath, jest.fn());
      } catch (e) {
        caught = e;
      }
      const elapsedMs = Date.now() - start;

      expect(caught).toBeInstanceOf(Error);
      expect(elapsedMs).toBeLessThan(1000);
      expect(runStrategySpy).toHaveBeenCalledTimes(1);
      expect(attemptedStrategies).not.toContain('web-cookies');
      expect(attemptedStrategies).not.toContain('tv-cookies');

      expect(caught.message).toContain('ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot');
      expect(caught.exitCode).toBe(1);
      expect(caught.failureCategory).toBe('BOT_DETECTION');
      expect(Array.isArray(caught.attempts)).toBe(true);
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0]).toEqual(
        expect.objectContaining({
          strategyId: attemptedStrategies[0],
          exitCode: 1,
          failureCategory: 'BOT_DETECTION',
          stderr_tail: expect.stringContaining('Sign in to confirm you\u2019re not a bot'),
        })
      );
    });

    it('prioritizes useCookies=true strategies first when cookies exist and fast-fails on expired cookies without retries', async () => {
      mockEnvForDownload(path.join(tempDir, 'cookies.txt'));
      const engine = new DownloadIntelligenceEngine();
      jest.spyOn(engine, 'probeDuration').mockResolvedValue(120);

      const attemptedStrategies: string[] = [];
      const runStrategySpy = jest.spyOn(engine as any, 'runStrategy').mockImplementation(async (strategy: any) => {
        attemptedStrategies.push(strategy.id);
        const err = new Error(BOT_STDERR);
        (err as any).stderr = BOT_STDERR;
        (err as any).exitCode = 1;
        (err as any).command = ['yt-dlp', '--cookies', '[REDACTED]'];
        throw err;
      });

      const outPath = path.join(tempDir, 'input_cookies.mp4');
      const start = Date.now();
      let caught: any;
      try {
        await engine.executeDownload('https://www.youtube.com/watch?v=GJZKGnyRVkI', outPath, jest.fn());
      } catch (e) {
        caught = e;
      }
      const elapsedMs = Date.now() - start;

      expect(caught).toBeInstanceOf(Error);
      expect(elapsedMs).toBeLessThan(1000);
      expect(runStrategySpy).toHaveBeenCalledTimes(2);
      expect(attemptedStrategies).toEqual(['android_vr', 'tv-cookies']);
      expect(caught.failureCategory).toBe('BOT_DETECTION');
      expect(caught.attempts).toHaveLength(2);
      expect(caught.attempts[0].strategyId).toBe('android_vr');
      expect(caught.attempts[1].strategyId).toBe('tv-cookies');
      expect(caught.attempts[1].exitCode).toBe(1);
    });

    it('fast-fails during probeDuration when bot detection hits without cookies', async () => {
      mockEnvForDownload(null);
      const engine = new DownloadIntelligenceEngine();
      const probeErr = new Error('ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot');
      (probeErr as any).isFastFailProbe = true;
      (probeErr as any).stderr = BOT_STDERR;
      (probeErr as any).exitCode = 1;
      (probeErr as any).failureCategory = 'BOT_DETECTION';
      (probeErr as any).command = ['yt-dlp', '--print', 'duration'];

      jest.spyOn(engine, 'probeDuration').mockRejectedValue(probeErr);
      const runStrategySpy = jest.spyOn(engine as any, 'runStrategy');

      let caught: any;
      try {
        await engine.executeDownload('https://www.youtube.com/watch?v=GJZKGnyRVkI', path.join(tempDir, 'p.mp4'), jest.fn());
      } catch (e) {
        caught = e;
      }

      expect(runStrategySpy).not.toHaveBeenCalled();
      expect(caught.failureCategory).toBe('BOT_DETECTION');
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0].strategyId).toBe('probe-duration');
      expect(caught.attempts[0].exitCode).toBe(1);
      expect(caught.attempts[0].failureCategory).toBe('BOT_DETECTION');
    });

    it('enforces the 11500ms pre-stream wall-clock deadline on unclassified errors', async () => {
      mockEnvForDownload(null);
      const engine = new DownloadIntelligenceEngine();
      jest.spyOn(engine, 'probeDuration').mockResolvedValue(60);

      let virtualNow = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => virtualNow);

      const runStrategySpy = jest.spyOn(engine as any, 'runStrategy').mockImplementation(async (...args: unknown[]) => {
        const preStreamDeadlineAt = args[7] as number | undefined;
        expect(typeof preStreamDeadlineAt).toBe('number');
        expect(preStreamDeadlineAt).toBe(1_700_000_000_000 + 11_500);
        virtualNow += 12_000; // exceed 11500ms pre-stream deadline on first failure
        const err = new Error('Unclassified intermittent transport error');
        (err as any).stderr = 'Unclassified intermittent transport error';
        (err as any).exitCode = 2;
        throw err;
      });

      let caught: any;
      try {
        await engine.executeDownload('https://www.youtube.com/watch?v=deadline', path.join(tempDir, 'd.mp4'), jest.fn());
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(runStrategySpy).toHaveBeenCalledTimes(1);
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0].failureCategory).toBe('UNKNOWN');
    });

    it('starts a fresh PRE_STREAM_DEADLINE_MS budget after probeDuration completes so probe latency does not starve strategy #1', async () => {
      mockEnvForDownload(null);
      const engine = new DownloadIntelligenceEngine();
      let virtualNow = 1_700_000_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => virtualNow);

      jest.spyOn(engine, 'probeDuration').mockImplementation(async () => {
        virtualNow += 12_000; // probe took > 11500ms
        return 60;
      });
      const runStrategySpy = jest.spyOn(engine as any, 'runStrategy').mockImplementation(async (...args: unknown[]) => {
        const preStreamDeadlineAt = args[7] as number | undefined;
        expect(preStreamDeadlineAt).toBe(1_700_000_012_000 + 11_500);
        virtualNow += 12_000;
        const err = new Error('Transport error');
        (err as any).stderr = 'Transport error';
        (err as any).exitCode = 2;
        throw err;
      });

      let caught: any;
      try {
        await engine.executeDownload('https://www.youtube.com/watch?v=deadline-pre', path.join(tempDir, 'd2.mp4'), jest.fn());
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(runStrategySpy).toHaveBeenCalledTimes(1);
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0].strategyId).toBe('android_vr');
    });

    it('preserves stderrStr when inactivityTimer sends SIGTERM (isThrottled === false)', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.useFakeTimers();

        class FakeChild extends EventEmitter {
          stdout = new EventEmitter();
          stderr = new EventEmitter();
          killed = false;
          kill = jest.fn((signal?: string) => {
            this.killed = true;
            this.emit('close', 1, signal || 'SIGTERM');
            return true;
          });
        }

        const fakeChild = new FakeChild();
        jest.doMock('child_process', () => ({
          spawn: jest.fn(() => fakeChild),
          execFile: jest.fn(),
        }));

        try {
          const { DownloadIntelligenceEngine: IsolatedEngine } = require('../../services/download/DownloadEngine');
          const engine = new IsolatedEngine();
          const strategy = { id: 'web', resolutionCap: '1080', useCookies: false, maxRetries: 0 };

          const promise = engine.runStrategy(
            strategy,
            'yt-dlp',
            'ffmpeg',
            'https://www.youtube.com/watch?v=inactivity',
            path.join(tempDir, 'inactivity.mp4'),
            null,
            jest.fn()
          );

          fakeChild.stderr.emit(
            'data',
            Buffer.from('[debug] stalled\nERROR: [youtube] xyz: Sign in to confirm you\u2019re not a bot\n')
          );

          // Advance past 25000ms inactivityTimer
          jest.advanceTimersByTime(25_100);

          let caught: any;
          try {
            await promise;
          } catch (e) {
            caught = e;
          }

          expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM');
          expect(caught).toBeInstanceOf(Error);
          expect(caught.message).not.toContain('KILLED_THROTTLED');
          expect(caught.message).toContain('ERROR: [youtube] xyz: Sign in to confirm you\u2019re not a bot');
          expect(caught.stderr).toContain('Sign in to confirm you\u2019re not a bot');
          expect(caught.exitCode).toBe(1);
        } finally {
          jest.useRealTimers();
          jest.dontMock('child_process');
        }
      });
    });
  });

  describe('3. YouTubeAcquisitionAdapter capability probe & PipelineError propagation', () => {
    it('probeCapabilities detects YTDLP_COOKIES_B64', () => {
      const adapter = new YouTubeAcquisitionAdapter();
      expect(adapter.probeCapabilities().hasCookies).toBe(false);

      process.env.YTDLP_COOKIES_B64 = Buffer.from('# Netscape HTTP Cookie File\n').toString('base64');
      expect(adapter.probeCapabilities().hasCookies).toBe(true);
    });

    it('propagates DownloadBotChallenge, ErrorCategory.AUTH, retryable=false, exitCode, stderr, suggestedFix, attempts, and concise error in message', async () => {
      const botStderr = '[debug] verbose\nERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot';
      const attempts = [
        {
          strategyId: 'android_vr',
          client: 'youtube:player_client=android_vr,tv',
          result: 'failed (BOT_DETECTION)',
          exitCode: 1,
          failureCategory: 'BOT_DETECTION' as const,
          duration_ms: 420,
          stderr_tail: botStderr,
        },
      ];

      const engineErr: any = new Error('All download strategies failed: ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot');
      engineErr.attempts = attempts;
      engineErr.exitCode = 1;
      engineErr.stderr = botStderr;
      engineErr.failureCategory = 'BOT_DETECTION';

      const mockEngine = {
        executeDownload: jest.fn().mockRejectedValue(engineErr),
      } as unknown as DownloadIntelligenceEngine;

      const adapter = new YouTubeAcquisitionAdapter(mockEngine);
      let caught: any;
      try {
        await adapter.acquire('https://www.youtube.com/watch?v=GJZKGnyRVkI', path.join(tempDir, 'out.mp4'));
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(PipelineError);
      expect(caught.code).toBe(PipelineErrorCode.DownloadBotChallenge);
      expect(caught.category).toBe(ErrorCategory.AUTH);
      expect(caught.retryable).toBe(false);
      expect(caught.exitCode).toBe(1);
      expect(caught.stderr).toContain('Sign in to confirm you\u2019re not a bot');
      expect(caught.rootCause).toContain('Sign in to confirm you\u2019re not a bot');
      expect(caught.suggestedFix).toBeTruthy();
      expect(caught.attempts).toEqual(attempts);
      expect(caught.metadata.attempts).toEqual(attempts);
      expect(caught.message).toContain('ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot');
    });
  });

  describe('4. videoWorker.ts terminal failure path & JobStateMachine.transition', () => {
    it.each([
      ['null from db.getJob(jobId)', null],
      ['direct job object from db.getJob(jobId)', { id: 'job-r1-test', status: 'processing' }],
    ])(
      'executes JobStateMachine.transition and persists download_attempts/ytDlpVersion/exit_code/stderr_tail/suggested_fix when db.getJob returns %s',
      async (_label, getJobReturnValue) => {
        const { processVideoJob } = require('../../workers/videoWorker');
        const { VideoProcessor } = require('../../services/videoProcessor');
        const { DatabaseService } = require('../../services/supabaseService');
        const { JobStateMachine, JobStatus } = require('../../utils/JobStateMachine');
        const { EnvironmentInspector } = require('../../services/download/EnvironmentInspector');
        const { AIService } = require('../../services/aiService');

        const dlAttempts = [
          {
            strategyId: 'web-cookies',
            client: 'youtube:player_client=web',
            result: 'failed (BOT_DETECTION)',
            exitCode: 1,
            failureCategory: 'BOT_DETECTION',
            duration_ms: 350,
            stderr_tail: 'ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot',
          },
        ];

        const dlErr = new PipelineError({
          category: ErrorCategory.AUTH,
          code: PipelineErrorCode.DownloadBotChallenge,
          message: 'YouTube bot challenge encountered (ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot)',
          stage: 'acquisition',
          component: 'YouTubeAcquisitionAdapter',
          provider: 'yt-dlp',
          retryable: false,
          exitCode: 1,
          suggestedFix: 'Provide fresh authenticated session cookies or client PO-token.',
          rootCause: 'ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot',
          metadata: { attempts: dlAttempts },
        });
        (dlErr as any).attempts = dlAttempts;
        (dlErr as any).stderr = 'ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot';

        jest.spyOn(EnvironmentInspector, 'getSnapshot').mockResolvedValue({
          ytDlpVersion: '2025.03.31',
          ffmpegVersion: '8.1',
          pythonVersion: 'Python 3.13.0',
          nodeVersion: process.version,
          os: process.platform,
          arch: process.arch,
          cpu: 'test',
          memory: '16GB',
          timezone: 'UTC',
        });

        const healthCheckSpy = jest.spyOn(AIService.prototype, 'healthCheck').mockResolvedValue(true as any);
        jest.spyOn(urlSafety, 'assertSafeRemoteVideoUrl').mockResolvedValue('https://www.youtube.com/watch?v=GJZKGnyRVkI');
        jest.spyOn(DatabaseService.prototype, 'getSupabase').mockReturnValue({
          from: () => ({
            select: () => ({
              eq: () => Promise.resolve({ data: [] }),
            }),
          }),
        } as any);
        jest.spyOn(DatabaseService.prototype, 'updateJob').mockResolvedValue({});
        jest.spyOn(DatabaseService.prototype, 'getJob').mockResolvedValue(getJobReturnValue as any);
        jest.spyOn(VideoProcessor.prototype, 'getCacheKey').mockReturnValue(`r1-nocache-${Date.now()}`);
        jest.spyOn(VideoProcessor.prototype, 'downloadVideo').mockRejectedValue(dlErr);

        const transitionSpy = jest.spyOn(JobStateMachine, 'transition').mockResolvedValue(undefined as any);

        let caughtErr: any;
        let resolvedVal: any;
        try {
          resolvedVal = await processVideoJob('job-r1-test', {
            videoUrl: 'https://www.youtube.com/watch?v=GJZKGnyRVkI',
            numClips: 2,
          });
        } catch (err) {
          caughtErr = err;
        }

        if (!caughtErr) {
          throw new Error(`Expected processVideoJob to reject, but resolved with: ${JSON.stringify(resolvedVal)}`);
        }
        expect(caughtErr.message).toContain('YouTube bot challenge encountered');

        // aiService.healthCheck() must not run before Stage 0 acquisition
        expect(healthCheckSpy).not.toHaveBeenCalled();

        const failedCall = transitionSpy.mock.calls.find((c) => c[2] === JobStatus.FAILED);
        expect(failedCall).toBeDefined();
        const transitionData = failedCall![3] as any;
        expect(transitionData.failed_reason).toContain('ERROR: [youtube] GJZKGnyRVkI: Sign in to confirm you\u2019re not a bot');
        expect(transitionData.performance_metrics.download_attempts).toEqual(dlAttempts);
        expect(transitionData.debug_data).toEqual(
          expect.objectContaining({
            stage: 'failed',
            ytDlpVersion: '2025.03.31',
            exit_code: 1,
            error_type: ErrorCategory.AUTH,
            suggested_fix: 'Provide fresh authenticated session cookies or client PO-token.',
            stderr_tail: expect.stringContaining('Sign in to confirm you\u2019re not a bot'),
            download: { attempts: dlAttempts },
          })
        );
      }
    );
  });

  describe('5. EnvironmentInspector.getSnapshot() deduplication, fallback & 5s degraded TTL', () => {
    it('deduplicates concurrent probes, uses 4000ms timeout, resolves ytDlpVersion via fallback, and expires degraded cache after 5000ms', async () => {
      await jest.isolateModulesAsync(async () => {
        let virtualNow = 1_700_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => virtualNow);

        let pythonYtDlpShouldSucceed = false;
        const execCalls: Array<{ bin: string; args: string[]; timeout?: number }> = [];

        const execFileMock = jest.fn((bin: string, args: string[], opts: any, cb: any) => {
          const callback = typeof opts === 'function' ? opts : cb;
          const options = typeof opts === 'function' ? {} : opts;
          execCalls.push({ bin, args, timeout: options?.timeout });

          if (args.includes('--version') && !args.includes('-m') && (bin.includes('yt-dlp') || bin.endsWith('yt-dlp.exe'))) {
            return callback(new Error('ENOENT yt-dlp'), '', 'not found');
          }
          if (bin === 'python3' && args.includes('yt_dlp')) {
            if (pythonYtDlpShouldSucceed) {
              return callback(null, '2025.04.01\n', '');
            }
            return callback(new Error('yt_dlp unavailable'), '', '');
          }
          if (args.includes('-version') && bin.includes('ffmpeg')) {
            return callback(null, 'ffmpeg version 8.1\n', '');
          }
          if ((bin === 'python3' || bin === 'python') && args.length === 1 && args[0] === '--version') {
            return callback(null, 'Python 3.13.0\n', '');
          }
          return callback(new Error('unexpected command'), '', '');
        });

        jest.doMock('child_process', () => ({ execFile: execFileMock }));
        jest.doMock('../../services/videoProcessor', () => ({
          getBinaryPath: (name: string) => name,
        }));

        try {
          const { EnvironmentInspector: IsolatedInspector } = require('../../services/download/EnvironmentInspector');

          // Concurrent calls share a single in-flight probe batch
          const [s1, s2, s3] = await Promise.all([
            IsolatedInspector.getSnapshot(),
            IsolatedInspector.getSnapshot(),
            IsolatedInspector.getSnapshot(),
          ]);

          expect(s1).toBe(s2);
          expect(s2).toBe(s3);
          expect(s1.ytDlpVersion).toBe('unknown');
          expect(s1.ffmpegVersion).toBe('ffmpeg version 8.1');
          expect(s1.pythonVersion).toBe('Python 3.13.0');
          expect(execCalls.every((c) => c.timeout === 4000)).toBe(true);

          const callsAfterFirstBatch = execCalls.length;

          // Within 5000ms degraded TTL -> cached 'unknown' returned without new probes
          virtualNow += 2000;
          const cachedDegraded = await IsolatedInspector.getSnapshot();
          expect(cachedDegraded.ytDlpVersion).toBe('unknown');
          expect(execCalls.length).toBe(callsAfterFirstBatch);

          // After 5000ms degraded TTL -> re-probes and resolves via python3 -m yt_dlp fallback
          pythonYtDlpShouldSucceed = true;
          virtualNow += 3500;
          const recovered = await IsolatedInspector.getSnapshot();
          expect(recovered.ytDlpVersion).toBe('2025.04.01');
          expect(execCalls.length).toBeGreaterThan(callsAfterFirstBatch);
        } finally {
          jest.dontMock('child_process');
          jest.dontMock('../../services/videoProcessor');
        }
      });
    });
  });
});
