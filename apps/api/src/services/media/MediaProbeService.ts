import { execFile } from 'child_process';
import fs from 'fs';
import { getBinaryPath } from '../videoProcessor';
import {
  MediaProbeData,
  MediaStreamInfo,
  ArtifactValidator,
  MediaArtifact,
  SourceInputType,
  PipelineError,
  ErrorCategory,
} from '@excerpt/clipping-core';

export class MediaProbeService {
  /**
   * Executes physical file existence checks and ffprobe to construct pure MediaProbeData.
   */
  public static async probeMedia(localPath: string, jobId?: string): Promise<MediaProbeData> {
    if (!fs.existsSync(localPath)) {
      throw new PipelineError({
        category: ErrorCategory.DOWNLOAD,
        message: `DOWNLOAD_CORRUPT_ARTIFACT: File does not exist at ${localPath}`,
        stage: 'download_validation',
        jobId,
        retryable: false,
      });
    }

    const stat = fs.statSync(localPath);
    const probeJson = await this.runFfprobe(localPath);
    const durationSec = parseFloat(probeJson.format?.duration || '0');

    const videoStreams: MediaStreamInfo[] = (probeJson.streams || [])
      .filter((s: any) => s.codec_type === 'video')
      .map((s: any) => ({
        codec: s.codec_name || 'unknown',
        width: s.width ? parseInt(s.width, 10) : undefined,
        height: s.height ? parseInt(s.height, 10) : undefined,
        fps: this.parseSafeFps(s.r_frame_rate),
        durationSec: s.duration ? parseFloat(s.duration) : undefined,
        bitrate: s.bit_rate ? parseInt(s.bit_rate, 10) : undefined,
      }));

    const audioStreams: MediaStreamInfo[] = (probeJson.streams || [])
      .filter((s: any) => s.codec_type === 'audio')
      .map((s: any) => ({
        codec: s.codec_name || 'unknown',
        durationSec: s.duration ? parseFloat(s.duration) : undefined,
        bitrate: s.bit_rate ? parseInt(s.bit_rate, 10) : undefined,
        sampleRate: s.sample_rate ? parseInt(s.sample_rate, 10) : undefined,
        channels: s.channels ? parseInt(s.channels, 10) : undefined,
      }));

    return {
      filePath: localPath,
      fileSizeBytes: stat.size,
      durationSec,
      videoStreams,
      audioStreams,
      formatTags: probeJson.format?.tags || {},
    };
  }

  /**
   * Safely calculates FPS from fractional string (e.g. "30000/1001" or "30/1") without eval().
   */
  public static parseSafeFps(rFrameRate?: string): number {
    if (!rFrameRate) return 30;
    const parts = rFrameRate.split('/');
    if (parts.length === 2) {
      const num = parseFloat(parts[0]);
      const den = parseFloat(parts[1]);
      if (den > 0 && !isNaN(num) && !isNaN(den)) {
        return Math.round((num / den) * 100) / 100;
      }
    }
    const parsed = parseFloat(rFrameRate);
    return !isNaN(parsed) && parsed > 0 ? parsed : 30;
  }

  public static runFfprobe(filePath: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const bin = getBinaryPath('ffprobe');
      const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath];

      execFile(bin, args, { timeout: 15000 }, (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch (jsonErr) {
          reject(jsonErr);
        }
      });
    });
  }

  /**
   * Combined I/O probe and validation convenience method for API workers.
   */
  public static async probeAndValidate(
    localPath: string,
    sourceUrl: string,
    sourceType: SourceInputType,
    jobId?: string
  ): Promise<MediaArtifact> {
    const probeData = await this.probeMedia(localPath, jobId);
    return ArtifactValidator.validateAndBuildArtifact(probeData, sourceUrl, sourceType, jobId);
  }
}
