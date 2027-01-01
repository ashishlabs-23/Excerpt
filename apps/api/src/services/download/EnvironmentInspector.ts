import { execFile } from 'child_process';
import os from 'os';
import { getBinaryPath } from '../videoProcessor';

export interface EnvironmentSnapshot {
  ytDlpVersion: string;
  ffmpegVersion: string;
  pythonVersion: string;
  nodeVersion: string;
  os: string;
  arch: string;
  cpu: string;
  memory: string;
  timezone: string;
}

const PROBE_TIMEOUT_MS = 4000;
const DEGRADED_CACHE_TTL_MS = 5000;

export class EnvironmentInspector {
  private static cache: EnvironmentSnapshot | null = null;
  private static cachedAtMs = 0;
  private static inFlightSnapshotPromise: Promise<EnvironmentSnapshot> | null = null;

  public static async getSnapshot(): Promise<EnvironmentSnapshot> {
    const isDegraded =
      this.cache &&
      (this.cache.ffmpegVersion === 'unknown' ||
        this.cache.ytDlpVersion === 'unknown' ||
        this.cache.pythonVersion === 'unknown');
    if (this.cache && (!isDegraded || Date.now() - this.cachedAtMs < DEGRADED_CACHE_TTL_MS)) {
      return this.cache;
    }

    if (this.inFlightSnapshotPromise) {
      return this.inFlightSnapshotPromise;
    }

    this.inFlightSnapshotPromise = (async () => {
      const [ytDlpVersion, ffmpegVersion, pythonVersion] = await Promise.all([
        this.resolveYtDlpVersion(),
        this.getCommandOutput(getBinaryPath('ffmpeg'), ['-version']).then(
          out => (out.split('\n')[0] || '').trim() || 'unknown'
        ),
        this.resolvePythonVersion()
      ]);

      const snapshot: EnvironmentSnapshot = {
        ytDlpVersion,
        ffmpegVersion,
        pythonVersion,
        nodeVersion: process.version,
        os: `${os.type()} ${os.release()}`,
        arch: os.arch(),
        cpu: os.cpus()[0]?.model || 'unknown',
        memory: `${Math.round(os.totalmem() / 1024 / 1024 / 1024)}GB`,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
      };

      if (
        snapshot.ytDlpVersion === 'unknown' ||
        snapshot.ffmpegVersion === 'unknown' ||
        snapshot.pythonVersion === 'unknown'
      ) {
        console.warn(
          `[EnvironmentInspector]: Degraded environment snapshot detected (ytDlp=${snapshot.ytDlpVersion}, ffmpeg=${snapshot.ffmpegVersion}, python=${snapshot.pythonVersion}). Using ${DEGRADED_CACHE_TTL_MS}ms TTL.`
        );
      }

      this.cache = snapshot;
      this.cachedAtMs = Date.now();
      return snapshot;
    })();

    try {
      return await this.inFlightSnapshotPromise;
    } finally {
      this.inFlightSnapshotPromise = null;
    }
  }

  private static async resolveYtDlpVersion(): Promise<string> {
    const primaryBin = getBinaryPath('yt-dlp');
    const primaryOut = await this.getCommandOutput(primaryBin, ['--version']);
    if (primaryOut !== 'unknown') {
      return primaryOut;
    }

    if (process.platform !== 'win32' && primaryBin !== '/usr/local/bin/yt-dlp') {
      const usrLocalOut = await this.getCommandOutput('/usr/local/bin/yt-dlp', ['--version']);
      if (usrLocalOut !== 'unknown') {
        return usrLocalOut;
      }
    }

    return this.getCommandOutput('python3', ['-m', 'yt_dlp', '--version']);
  }

  private static async resolvePythonVersion(): Promise<string> {
    const py3 = await this.getCommandOutput('python3', ['--version']);
    if (py3 !== 'unknown') return py3;
    return this.getCommandOutput('python', ['--version']);
  }

  private static getCommandOutput(bin: string, args: string[]): Promise<string> {
    return new Promise((resolve) => {
      execFile(bin, args, { timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
        if (err) return resolve('unknown');
        const trimmed = (stdout || '').trim();
        resolve(trimmed || 'unknown');
      });
    });
  }
}
