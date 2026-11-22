import { MediaArtifact, SourceInputType } from './MediaArtifact';
import { PipelineError, ErrorCategory } from '../types/errorTaxonomy';

export interface MediaStreamInfo {
  codec: string;
  width?: number;
  height?: number;
  durationSec?: number;
  bitrate?: number;
  fps?: number;
  sampleRate?: number;
  channels?: number;
}

export interface MediaProbeData {
  filePath: string;
  fileSizeBytes: number;
  durationSec: number;
  videoStreams: MediaStreamInfo[];
  audioStreams: MediaStreamInfo[];
  formatTags?: Record<string, any>;
}

export interface ArtifactValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

export class ArtifactValidator {
  /**
   * Pure in-memory validation of MediaProbeData.
   * Returns isValid boolean with descriptive error and warning messages.
   * Performs zero disk, child process, or network I/O.
   */
  public static validate(probeData: MediaProbeData): ArtifactValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!probeData || typeof probeData !== 'object') {
      return {
        isValid: false,
        errors: ['MediaProbeData must be a non-null object'],
        warnings: [],
      };
    }

    if (!probeData.filePath || typeof probeData.filePath !== 'string' || probeData.filePath.trim().length === 0) {
      errors.push('filePath is required and cannot be empty');
    } else if (/\.(part|ytdl)$/i.test(probeData.filePath)) {
      errors.push(`Temporary part file detected: ${probeData.filePath}`);
    }

    if (typeof probeData.fileSizeBytes !== 'number' || isNaN(probeData.fileSizeBytes) || probeData.fileSizeBytes < 1000) {
      errors.push(`Invalid or corrupted file size (${probeData.fileSizeBytes ?? 0} bytes; minimum required is 1000 bytes)`);
    }

    if (typeof probeData.durationSec !== 'number' || isNaN(probeData.durationSec) || probeData.durationSec <= 0) {
      errors.push(`Invalid media duration (${probeData.durationSec}s)`);
    }

    const videoStreams = Array.isArray(probeData.videoStreams) ? probeData.videoStreams : [];
    const audioStreams = Array.isArray(probeData.audioStreams) ? probeData.audioStreams : [];

    if (videoStreams.length === 0 && audioStreams.length === 0) {
      errors.push('No valid video or audio streams found in container');
    }

    if (videoStreams.length > 0) {
      const vStream = videoStreams[0];
      if (!vStream.codec || vStream.codec === 'unknown') {
        warnings.push('Video stream codec is unknown or missing');
      }
      if (vStream.width !== undefined && vStream.width <= 0) {
        errors.push(`Invalid video stream width (${vStream.width})`);
      }
      if (vStream.height !== undefined && vStream.height <= 0) {
        errors.push(`Invalid video stream height (${vStream.height})`);
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Pure in-memory construction and validation of canonical MediaArtifact.
   * Throws PipelineError if validation fails.
   */
  public static validateAndBuildArtifact(
    probeData: MediaProbeData,
    sourceUrl: string,
    sourceType: SourceInputType,
    jobId?: string
  ): MediaArtifact {
    const validation = this.validate(probeData);
    if (!validation.isValid) {
      throw new PipelineError({
        category: ErrorCategory.DOWNLOAD,
        message: `DOWNLOAD_CORRUPT_ARTIFACT: ${validation.errors.join('; ')}`,
        stage: 'download_validation',
        jobId,
        retryable: false,
      });
    }

    const videoStream = probeData.videoStreams?.[0];
    const audioStream = probeData.audioStreams?.[0];

    return {
      id: jobId || `media_${Date.now()}`,
      sourceType,
      sourceUrl,
      storagePath: probeData.filePath,
      localPath: probeData.filePath,
      durationSec: probeData.durationSec,
      width: videoStream?.width || 1280,
      height: videoStream?.height || 720,
      fps: videoStream?.fps || 30,
      videoCodec: videoStream?.codec || 'unknown',
      audioCodec: audioStream?.codec || 'unknown',
      hasAudio: Boolean(audioStream),
      sampleRate: audioStream?.sampleRate,
      channels: audioStream?.channels,
      fileSizeBytes: probeData.fileSizeBytes,
      metadata: probeData.formatTags || {},
    };
  }
}
