import { execFile, spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { assertSafeRemoteVideoUrl } from '../urlSafety';
import { withYtDlpCookies } from '../../lib/cookieHelper';
import { getBinaryPath } from '../videoProcessor'; 
import { StrategyManager } from './StrategyManager';
import { TelemetryCollector } from './TelemetryCollector';
import { EnvironmentInspector } from './EnvironmentInspector';
import { FailureClassifier } from './FailureClassifier';
import { DownloadStrategy, DownloadAttempt, FailureCategory } from './types';
import { EnvProxyProvider } from './ProxyProvider';
import { FormatResolver } from './FormatResolver';
import { parseYtDlpHeatmap, HeatmapSegment } from './heatmapParser';

const PRE_STREAM_DEADLINE_MS = 11500;

export function readHeatmapFromInfoJson(videoPath: string): HeatmapSegment[] | undefined {
  const candidates = [
    videoPath.replace(/\.[^/.]+$/, '') + '.info.json',
    videoPath + '.info.json',
  ];
  for (const infoPath of candidates) {
    try {
      if (!fs.existsSync(infoPath)) continue;
      const raw = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      const parsed = parseYtDlpHeatmap(raw?.heatmap);
      if (parsed.length > 0) return parsed;
    } catch {
      // Sidecar metadata is optional; never fail download on malformed info JSON.
    }
  }
  return undefined;
}

export class DownloadIntelligenceEngine {
  private strategyManager = new StrategyManager();
  private proxyProvider = new EnvProxyProvider();
  
  private readonly THROTTLE_THRESHOLD_BPS = 15 * 1024;
  private readonly THROTTLE_TIME_LIMIT_MS = 15000; 

  private getYtDlpOptionalArgs(cookiesPath: string | null, strategy: DownloadStrategy): string[] {
    const args: string[] = [];
    if (strategy.useCookies && cookiesPath) {
      args.push('--cookies', cookiesPath);
    }
    const proxyUrl = strategy.proxyProvider?.getProxyUrl() || this.proxyProvider.getProxyUrl();
    if (proxyUrl) {
      args.push('--proxy', proxyUrl);
    }
    return args;
  }

  public async probeDuration(url: string, cookiePath?: string | null): Promise<number | null> {
    try {
      const bin = getBinaryPath('yt-dlp');
      const args = ['--print', 'duration', '--no-playlist', '--socket-timeout', '3'];
      if (cookiePath) {
        args.push('--cookies', cookiePath);
      }
      args.push(url);

      return await new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: 3500 }, (err, stdout, stderr) => {
          if (err) {
            const stderrStr = (stderr || '').toString().trim();
            const combined = stderrStr || err.message || '';
            const httpStatus = FailureClassifier.extractHttpStatus(combined);
            const category = FailureClassifier.classify(combined, httpStatus);
            if (FailureClassifier.isFastFailCategory(category, Boolean(cookiePath))) {
              const fastFailErr = new Error(FailureClassifier.extractConciseError(combined) || combined);
              (fastFailErr as any).isFastFailProbe = true;
              (fastFailErr as any).stderr = stderrStr || err.message;
              (fastFailErr as any).exitCode = typeof (err as any).code === 'number' ? (err as any).code : 1;
              (fastFailErr as any).failureCategory = category;
              (fastFailErr as any).command = [bin, ...args];
              return reject(fastFailErr);
            }
            return resolve(null);
          }
          try {
            const duration = parseFloat((stdout || '').trim());
            resolve(isNaN(duration) ? null : duration);
          } catch {
            resolve(null);
          }
        });
      });
    } catch (err: any) {
      if (err?.isFastFailProbe) {
        throw err;
      }
      return null;
    }
  }

  public async probeMedia(filePath: string): Promise<{ width: number; height: number; vcodec: string; acodec: string }> {
    const ffprobeBin = getBinaryPath('ffprobe');
    return new Promise((resolve) => {
      execFile(
        ffprobeBin,
        [
          '-v', 'error',
          '-show_entries', 'stream=width,height,codec_name,codec_type',
          '-of', 'json',
          filePath,
        ],
        { timeout: 10000 },
        (err, stdout) => {
          if (err || !stdout) {
            return resolve({ width: 0, height: 0, vcodec: 'unknown', acodec: 'unknown' });
          }
          try {
            const data = JSON.parse(stdout);
            const vStream = (data.streams || []).find((s: any) => s.codec_type === 'video');
            const aStream = (data.streams || []).find((s: any) => s.codec_type === 'audio');
            resolve({
              width: Number(vStream?.width) || 0,
              height: Number(vStream?.height) || 0,
              vcodec: vStream?.codec_name || 'unknown',
              acodec: aStream?.codec_name || 'unknown',
            });
          } catch {
            resolve({ width: 0, height: 0, vcodec: 'unknown', acodec: 'unknown' });
          }
        }
      );
    });
  }

  public async executeDownload(
    url: string,
    outputPath: string,
    onProgress: (percent: number, speed: string, eta: string, strategy: string) => void
  ): Promise<{ outputPath: string; attempts: DownloadAttempt[]; heatmap?: HeatmapSegment[] }> {
    const safeUrl = await assertSafeRemoteVideoUrl(url);

    // Fast-path: Direct media stream (MP4 / WEBM / MOV)
    if (/\.(mp4|webm|mov|m4v)(\?.*)?$/i.test(safeUrl)) {
      console.log(`[DownloadEngine]: 🚀 Direct media URL detected. Initiating fast HTTP stream download...`);
      try {
        // @ts-ignore
        const fetch = (await import('node-fetch')).default;
        const res = await fetch(safeUrl);
        if (res.ok && res.body) {
          const fileStream = fs.createWriteStream(outputPath);
          const totalSize = parseInt(res.headers.get('content-length') || '0', 10);
          let downloaded = 0;

          await new Promise<void>((resolve, reject) => {
            res.body!.on('data', (chunk: Buffer) => {
              downloaded += chunk.length;
              if (totalSize > 0) {
                const percent = Math.min(100, Math.round((downloaded / totalSize) * 100));
                onProgress(percent, `${(downloaded / (1024 * 1024)).toFixed(1)}MB`, '00:05', 'direct-stream');
              }
            });
            res.body!.pipe(fileStream);
            res.body!.on('error', reject);
            fileStream.on('finish', resolve);
            fileStream.on('error', reject);
          });

          if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1000) {
            console.log(`[DownloadEngine]: Direct HTTP stream download complete (${(fs.statSync(outputPath).size / 1024 / 1024).toFixed(1)}MB)`);
            return { outputPath, attempts: [{ strategyId: 'direct-stream', success: true, durationMs: 1000 }] as any };
          }
        }
      } catch (directErr: any) {
        console.warn(`[DownloadEngine]: Direct HTTP stream failed (${directErr.message}), falling back to yt-dlp...`);
      }
    }

    const bin = getBinaryPath('yt-dlp');
    const ffmpegBin = getBinaryPath('ffmpeg');

    return withYtDlpCookies(async (cookiePath) => {
      const envSnapshot = await EnvironmentInspector.getSnapshot();
      const downloadStartMs = Date.now();
      let hasStreamedBytes = false;
      const attempts: DownloadAttempt[] = [];
      let lastErrorMsg = '';
      let lastStderr = '';
      let lastExitCode = 1;
      let lastCategory: FailureCategory = 'UNKNOWN';

      console.log(`[DownloadEngine]: Probing duration for smart resolution capping...`);
      let duration: number | null = null;
      try {
        duration = await this.probeDuration(safeUrl, cookiePath);
      } catch (probeErr: any) {
        const telemetry = new TelemetryCollector('probe-duration');
        await telemetry.populateEnvironment(envSnapshot);
        const probeMsg = probeErr?.stderr || probeErr?.message || String(probeErr);
        telemetry.setCommand(this.redactSecrets(probeErr?.command || []));
        telemetry.recordFailure(Date.now() - downloadStartMs, probeMsg, undefined, probeErr?.exitCode ?? 1);
        attempts.push(telemetry.build());

        const conciseReason = FailureClassifier.extractConciseError(probeMsg) || 'Video probe failed';
        const e = new Error(`All download strategies failed: ${conciseReason}`);
        (e as any).attempts = attempts;
        (e as any).exitCode = probeErr?.exitCode ?? 1;
        (e as any).stderr = probeMsg;
        (e as any).failureCategory = probeErr?.failureCategory || attempts[0]?.failureCategory || 'UNKNOWN';
        throw e;
      }

      // Start strategy pre-stream deadline after probeDuration so probe latency doesn't starve Innertube fallbacks
      const preStreamDeadlineAt = Date.now() + PRE_STREAM_DEADLINE_MS;

      const rawStrategies = this.strategyManager.getStrategiesForVideo(duration);
      const hasCookies = Boolean(cookiePath);
      const orderedStrategies = hasCookies
        ? [
            ...rawStrategies.filter(s => !s.useCookies),
            ...rawStrategies.filter(s => s.useCookies),
          ]
        : rawStrategies.filter(s => !s.useCookies);

      let abortAllStrategies = false;
      let jumpToCookiesOnly = false;
      let cookieStrategyAttempted = false;

      for (let index = 0; index < orderedStrategies.length; index++) {
        const strategy = orderedStrategies[index];
        if (abortAllStrategies) break;
        if (jumpToCookiesOnly && !strategy.useCookies) continue;

        let currentRetries = 0;
        let success = false;
        let effectiveMaxRetries = strategy.maxRetries;

        while (currentRetries <= effectiveMaxRetries && !success && !abortAllStrategies) {
          if (!hasStreamedBytes && Date.now() >= preStreamDeadlineAt) {
            console.warn(`[DownloadEngine]: Pre-stream fast-fail deadline (${PRE_STREAM_DEADLINE_MS}ms) reached before starting ${strategy.id}. Aborting remaining strategies.`);
            abortAllStrategies = true;
            break;
          }

          const telemetry = new TelemetryCollector(strategy.id, strategy.extractorArgs);
          await telemetry.populateEnvironment(envSnapshot);
          if (strategy.useCookies) {
            cookieStrategyAttempted = true;
          }

          const startTime = Date.now();
          try {
            console.log(`[DownloadEngine]: Attempting Strategy ${index + 1}/${orderedStrategies.length} (${strategy.id}) - Retry ${currentRetries}/${effectiveMaxRetries}`);

            const { outputPath: finalOutputPath, command, finalSpeedBps, heatmap: strategyHeatmap } = await this.runStrategy(
              strategy,
              bin,
              ffmpegBin,
              safeUrl,
              outputPath,
              cookiePath,
              (percent, speed, eta) => {
                if (percent > 0) hasStreamedBytes = true;
                onProgress(percent, speed, eta, strategy.id);
              },
              preStreamDeadlineAt
            );

            // Post-download quality floor validation & media telemetry
            const media = await this.probeMedia(finalOutputPath);
            console.log(`[DownloadEngine]: Probed downloaded media (${strategy.id}): ${media.width}x${media.height} (v=${media.vcodec}, a=${media.acodec})`);

            if (media.height > 0 && media.height < 720 && !strategy.allowLowResolutionFallback) {
              throw new Error(`[DownloadEngine]: Downloaded media resolution (${media.height}p) violates quality floor (>=720p). Rejecting degraded download.`);
            }

            telemetry.setCommand(this.redactSecrets(command));
            telemetry.recordMediaInfo({
              selectedHeight: media.height,
              selectedWidth: media.width,
              selectedVideoCodec: media.vcodec,
              selectedAudioCodec: media.acodec,
              isLowResolutionSource: media.height < 720,
            });
            telemetry.recordSuccess(Date.now() - startTime, finalSpeedBps ? finalSpeedBps / (1024 * 1024) : undefined);
            attempts.push(telemetry.build());

            this.strategyManager.recordResult(strategy.id, true);
            const heatmap = strategyHeatmap ?? readHeatmapFromInfoJson(finalOutputPath);
            console.log(`[DownloadEngine]: Success with ${strategy.id} (${media.width}x${media.height})`);
            return { outputPath: finalOutputPath, attempts, heatmap };

          } catch (error: any) {
            const errMsg = error.message || String(error);
            const rawStderr = error.stderr || errMsg;
            const exitCode = typeof error.exitCode === 'number' ? error.exitCode : 1;

            telemetry.setCommand(this.redactSecrets(error.command || []));
            telemetry.recordFailure(Date.now() - startTime, rawStderr, undefined, exitCode);
            const attemptRecord = telemetry.build();
            attempts.push(attemptRecord);

            const category: FailureCategory = attemptRecord.failureCategory || 'UNKNOWN';
            lastErrorMsg = errMsg;
            lastStderr = rawStderr;
            lastExitCode = exitCode;
            lastCategory = category;

            const conciseLog = FailureClassifier.extractConciseError(rawStderr) || errMsg.substring(0, 120);
            console.error(`[DownloadEngine]: Strategy ${strategy.id} failed (${category}, exit=${exitCode}): ${conciseLog}`);
            this.cleanupPartialFiles(outputPath);

            if (FailureClassifier.isFastFailCategory(category, hasCookies)) {
              console.warn(`[DownloadEngine]: Fast-failing immediately on ${category} (hasCookies=${hasCookies}).`);
              abortAllStrategies = true;
              break;
            }

            if (category === 'BOT_DETECTION' || category === 'LOGIN_REQUIRED') {
              effectiveMaxRetries = 0;
              if (strategy.useCookies || cookieStrategyAttempted) {
                console.warn(`[DownloadEngine]: Authenticated strategy hit ${category}. Fast-failing immediately.`);
                abortAllStrategies = true;
                break;
              }
              const hasRemainingCookieStrategy = orderedStrategies
                .slice(index + 1)
                .some(s => s.useCookies);
              if (hasRemainingCookieStrategy) {
                console.warn(`[DownloadEngine]: Unauthenticated strategy hit ${category}. Jumping directly to cookie strategies.`);
                jumpToCookiesOnly = true;
                break;
              } else {
                abortAllStrategies = true;
                break;
              }
            }

            if (!hasStreamedBytes && Date.now() >= preStreamDeadlineAt) {
              console.warn(`[DownloadEngine]: Pre-stream fast-fail deadline (${PRE_STREAM_DEADLINE_MS}ms) reached. Aborting remaining strategies.`);
              abortAllStrategies = true;
              break;
            }

            currentRetries++;
          }
        }

        this.strategyManager.recordResult(strategy.id, false);
        if (abortAllStrategies) break;
      }

      const conciseReason = FailureClassifier.extractConciseError(lastStderr || lastErrorMsg) || 'Unknown error';
      const e = new Error(`All download strategies failed: ${conciseReason}`);
      (e as any).attempts = attempts;
      (e as any).exitCode = lastExitCode;
      (e as any).stderr = lastStderr || lastErrorMsg;
      (e as any).failureCategory = lastCategory;
      throw e;
    });
  }

  private redactSecrets(command: string[]): string[] {
    return command.map(arg => {
      if (arg.includes('cookies.txt')) return '[REDACTED_COOKIES_PATH]';
      if (arg.includes('http://') || arg.includes('https://') && arg.includes('@')) {
        // Redact basic auth in proxy URLs
        return arg.replace(/\/\/[^:]+:[^@]+@/, '//[REDACTED_AUTH]@');
      }
      return arg;
    });
  }

  private cleanupPartialFiles(outputPath: string) {
    const dir = path.dirname(outputPath);
    try {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir);
      for (const f of files) {
        if (f.startsWith('input') && (f.endsWith('.part') || f.endsWith('.ytdl'))) {
          fs.unlinkSync(path.join(dir, f));
        }
      }
    } catch (e) {
      console.warn(`[DownloadEngine]: Cleanup warning: ${(e as any).message}`);
    }
  }

  private runStrategy(
    strategy: DownloadStrategy,
    bin: string,
    ffmpegBin: string,
    url: string,
    outputPath: string,
    cookiePath: string | null,
    onProgress: (percent: number, speed: string, eta: string) => void,
    preStreamDeadlineAt?: number
  ): Promise<{ outputPath: string; command: string[], finalSpeedBps?: number; heatmap?: HeatmapSegment[] }> {
    return new Promise((resolve, reject) => {
      const cap = Number(strategy.resolutionCap) || 1080;
      const formatResolution = FormatResolver.resolve([], cap);
      const formatSelector = formatResolution.selector;

      const args = [
        '-f', formatSelector,
        '--merge-output-format', 'mp4',
        '-o', outputPath,
        '--no-playlist',
        '--no-cache-dir',
      ];
      if (ffmpegBin !== 'ffmpeg' && ffmpegBin !== 'ffmpeg.exe') {
        args.push('--ffmpeg-location', ffmpegBin);
      }
      
      if (strategy.extractorArgs) {
        args.push('--extractor-args', strategy.extractorArgs);
      }
      if (strategy.userAgent) {
        args.push('--user-agent', strategy.userAgent);
      }

      args.push(
        '--js-runtimes', 'node',
        '--sleep-requests', '0.5',
        '--geo-bypass',
        '--write-info-json',
        '--no-write-subs',
        '--no-embed-subs',
        '--no-write-auto-subs',
        '--retries', '1', // Handled by our StrategyManager now
        '--extractor-retries', '0',
        '--socket-timeout', '8',
        '--fragment-retries', '3',
        '--sleep-interval', '1',
        '--limit-rate', strategy.rateLimit || '10M',
        '--no-check-certificates',
        '--verbose',
        ...this.getYtDlpOptionalArgs(cookiePath, strategy),
        '--newline',
        '--progress',
        url
      );

      const command = [bin, ...args];
      let slowTimer: NodeJS.Timeout | null = null;
      let preStreamTimer: NodeJS.Timeout | null = null;
      let childProcess: ChildProcess | null = null;
      let isThrottled = false;
      let preStreamTimedOut = false;
      let hasReceivedProgressBytes = false;
      let lastSpeedBps = -1;
      let settled = false;
      
      childProcess = spawn(bin, args);

      if (preStreamDeadlineAt !== undefined) {
        const remainingPreStreamMs = Math.max(1000, preStreamDeadlineAt - Date.now());
        preStreamTimer = setTimeout(() => {
          if (!hasReceivedProgressBytes && !settled) {
            preStreamTimedOut = true;
            console.warn(`[DownloadEngine]: Pre-stream deadline (${PRE_STREAM_DEADLINE_MS}ms) expired before download progress arrived. Aborting strategy ${strategy.id}...`);
            if (childProcess && !childProcess.killed) {
              childProcess.kill('SIGTERM');
            }
          }
        }, remainingPreStreamMs);
      }

      let stdoutStr = '';
      let stderrStr = '';
      
      let inactivityTimer: NodeJS.Timeout | null = null;
      let lastKnownSize = 0;
      
      const resetInactivityTimer = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          let currentSize = 0;
          try {
            if (fs.existsSync(outputPath)) {
              currentSize = fs.statSync(outputPath).size;
            } else {
              const dir = path.dirname(outputPath);
              if (fs.existsSync(dir)) {
                const files = fs.readdirSync(dir);
                for (const f of files) {
                  if (f.startsWith('input')) {
                    try { currentSize += fs.statSync(path.join(dir, f)).size; } catch {}
                  }
                }
              }
            }
          } catch {}
          
          if (currentSize > lastKnownSize) {
            lastKnownSize = currentSize;
            resetInactivityTimer();
            return;
          }
          
          console.warn(`[DownloadEngine]: No stdout/stderr or disk byte growth from yt-dlp for 25s. Aborting strategy...`);
          if (childProcess && !childProcess.killed) {
            childProcess.kill('SIGTERM');
          }
        }, 25000);
      };
      resetInactivityTimer();

      childProcess.stdout?.on('data', (data) => {
        resetInactivityTimer();
        const msg = data.toString();
        if (stdoutStr.length < 50000) stdoutStr += msg;
        
        const lines = msg.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.includes('%')) continue;
          
          const percentMatch = trimmed.match(/(\d+(\.\d+)?)%/);
          const speedMatch = trimmed.match(/at\s+([\d.]+)(KiB|MiB|GiB|B)\/s/);
          const etaMatch = trimmed.match(/ETA\s+([\d:]+)/);

          let speedBps = -1;
          if (speedMatch) {
            const val = parseFloat(speedMatch[1]);
            const unit = speedMatch[2];
            if (unit === 'B') speedBps = val;
            else if (unit === 'KiB') speedBps = val * 1024;
            else if (unit === 'MiB') speedBps = val * 1024 * 1024;
            else if (unit === 'GiB') speedBps = val * 1024 * 1024 * 1024;
            lastSpeedBps = speedBps;
          }

          if (percentMatch && percentMatch[1]) {
            const percent = parseFloat(percentMatch[1]);
            if ((percent > 0 || speedBps > 0) && !hasReceivedProgressBytes) {
              hasReceivedProgressBytes = true;
              if (preStreamTimer) {
                clearTimeout(preStreamTimer);
                preStreamTimer = null;
              }
            }
            const speedStr = speedMatch ? `${speedMatch[1]}${speedMatch[2]}/s` : 'unknown';
            const etaStr = etaMatch ? etaMatch[1] : 'unknown';
            onProgress(percent, speedStr, etaStr);
          }

          if (speedBps !== -1 && speedBps < this.THROTTLE_THRESHOLD_BPS) {
            if (!slowTimer) {
              slowTimer = setTimeout(() => {
                console.warn(`[DownloadEngine]: Download throttled (<100KiB/s) for 15s. Aborting strategy.`);
                isThrottled = true;
                if (childProcess && !childProcess.killed) {
                  childProcess.kill('SIGTERM');
                }
              }, this.THROTTLE_TIME_LIMIT_MS);
            }
          } else {
            if (slowTimer) {
              clearTimeout(slowTimer);
              slowTimer = null;
            }
          }
        }
      });

      childProcess.stderr?.on('data', (data) => {
        resetInactivityTimer();
        const msg = data.toString();
        if (stderrStr.length < 50000) stderrStr += msg;
      });

      const killTimeout = setTimeout(() => {
        if (childProcess && !childProcess.killed) {
          childProcess.kill('SIGKILL');
          if (!settled) {
            settled = true;
            if (preStreamTimer) clearTimeout(preStreamTimer);
            const err = new Error('Process timed out after 90 seconds');
            (err as any).command = command;
            (err as any).exitCode = 1;
            (err as any).stderr = stderrStr;
            reject(err);
          }
        }
      }, 1000 * 90);

      childProcess.on('error', (spawnErr: Error) => {
        clearTimeout(killTimeout);
        if (slowTimer) clearTimeout(slowTimer);
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (preStreamTimer) clearTimeout(preStreamTimer);
        if (settled) return;
        settled = true;
        const err = new Error(spawnErr.message || 'Failed to spawn yt-dlp');
        (err as any).command = command;
        (err as any).exitCode = 1;
        (err as any).stderr = stderrStr || spawnErr.message;
        reject(err);
      });

      childProcess.on('close', (code, signal) => {
        clearTimeout(killTimeout);
        if (slowTimer) clearTimeout(slowTimer);
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (preStreamTimer) clearTimeout(preStreamTimer);
        if (settled) return;
        
        if (isThrottled) {
          settled = true;
          const err = new Error('KILLED_THROTTLED: Download was too slow (< 100KiB/s)');
          (err as any).command = command;
          (err as any).exitCode = code ?? 1;
          (err as any).stderr = stderrStr;
          return reject(err);
        }

        if (code !== 0) {
          if (signal !== 'SIGTERM' && fs.existsSync(outputPath)) {
            settled = true;
            return resolve({ outputPath, command, finalSpeedBps: lastSpeedBps, heatmap: readHeatmapFromInfoJson(outputPath) });
          }
          settled = true;
          const errorLines = stderrStr
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => /\bERROR:/i.test(l));
          const timeoutNote = preStreamTimedOut
            ? `Pre-stream deadline (${PRE_STREAM_DEADLINE_MS}ms) expired before download progress arrived`
            : '';
          const footer = `Exited with code ${code ?? 1} signal ${signal}`;
          const rawMessage = [
            ...errorLines,
            stderrStr,
            stdoutStr,
            timeoutNote,
            footer,
          ].filter((part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx).join('\n');
          const err = new Error(rawMessage);
          (err as any).command = command;
          (err as any).exitCode = code ?? 1;
          (err as any).stderr = stderrStr || rawMessage;
          return reject(err);
        }

        if (!fs.existsSync(outputPath)) {
          const dir = path.dirname(outputPath);
          const files = fs.readdirSync(dir);
          const matches = files
            .filter(f => f.startsWith('input') && !f.endsWith('.part') && !f.endsWith('.ytdl') && !f.endsWith('.tmp') && (f.endsWith('.mp4') || f.endsWith('.webm') || f.endsWith('.mkv')))
            .map(f => ({ name: f, size: fs.statSync(path.join(dir, f)).size }))
            .sort((a, b) => b.size - a.size);

          if (matches.length > 0) {
            settled = true;
            const matchPath = path.join(dir, matches[0].name);
            try {
              fs.renameSync(matchPath, outputPath);
              return resolve({ outputPath, command, finalSpeedBps: lastSpeedBps, heatmap: readHeatmapFromInfoJson(outputPath) });
            } catch {
              return resolve({ outputPath: matchPath, command, finalSpeedBps: lastSpeedBps, heatmap: readHeatmapFromInfoJson(matchPath) });
            }
          } else {
            settled = true;
            const err = new Error(`File not found at ${outputPath}`);
            (err as any).command = command;
            (err as any).exitCode = 1;
            (err as any).stderr = stderrStr;
            return reject(err);
          }
        }

        settled = true;
        resolve({ outputPath, command, finalSpeedBps: lastSpeedBps, heatmap: readHeatmapFromInfoJson(outputPath) });
      });


    });
  }
}
