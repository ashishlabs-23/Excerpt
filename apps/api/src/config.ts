import { execFile } from 'child_process';
import util from 'util';
import fs from 'fs';
import path from 'path';

const execFileAsync = util.promisify(execFile);

export type GenerationMode = 'draft' | 'quality';

export type HardwareEncoderType =
  | 'qsv'
  | 'h264_qsv'
  | 'mf'
  | 'h264_mf'
  | 'nvenc'
  | 'h264_nvenc'
  | 'videotoolbox'
  | 'h264_videotoolbox'
  | 'cpu'
  | 'libx264'
  | 'auto';

export interface HardwareEncoderProfile {
  name: string;
  videoCodec: string;
  supportedPlatforms: NodeJS.Platform[];
  getArgs: (isDraft: boolean) => string[];
}

export function getFfmpegThreads(): string {
  const raw = process.env.EXCERPT_FFMPEG_THREADS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    return raw;
  }
  return '0';
}

export const HARDWARE_ENCODER_CONFIGS: Record<string, HardwareEncoderProfile> = {
  qsv: {
    name: 'Intel Quick Sync Video (h264_qsv)',
    videoCodec: 'h264_qsv',
    supportedPlatforms: ['win32', 'linux'],
    getArgs: (isDraft: boolean) => [
      '-c:v', 'h264_qsv',
      '-preset', isDraft ? 'veryfast' : 'medium',
      '-global_quality', isDraft ? '25' : '20',
      '-pix_fmt', 'nv12',
      '-c:a', 'aac',
      '-b:a', isDraft ? '192k' : '320k',
      '-ar', '48000',
      '-movflags', '+faststart'
    ]
  },
  mf: {
    name: 'Windows MediaFoundation (h264_mf)',
    videoCodec: 'h264_mf',
    supportedPlatforms: ['win32'],
    getArgs: (isDraft: boolean) => [
      '-c:v', 'h264_mf',
      '-b:v', isDraft ? '5M' : '8M',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', isDraft ? '192k' : '320k',
      '-ar', '48000',
      '-movflags', '+faststart'
    ]
  },
  nvenc: {
    name: 'NVIDIA NVENC (h264_nvenc)',
    videoCodec: 'h264_nvenc',
    supportedPlatforms: ['win32', 'linux'],
    getArgs: (isDraft: boolean) => [
      '-c:v', 'h264_nvenc',
      '-preset', isDraft ? 'p4' : 'p6',
      '-cq', isDraft ? '22' : '19',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', isDraft ? '192k' : '320k',
      '-ar', '48000',
      '-movflags', '+faststart'
    ]
  },
  videotoolbox: {
    name: 'Apple VideoToolbox (h264_videotoolbox)',
    videoCodec: 'h264_videotoolbox',
    supportedPlatforms: ['darwin'],
    getArgs: (isDraft: boolean) => [
      '-c:v', 'h264_videotoolbox',
      '-b:v', isDraft ? '4M' : '6M',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', isDraft ? '192k' : '320k',
      '-ar', '48000',
      '-movflags', '+faststart'
    ]
  },
  libx264: {
    name: 'CPU Reference Software Encoder (libx264)',
    videoCodec: 'libx264',
    supportedPlatforms: ['win32', 'linux', 'darwin'],
    getArgs: (isDraft: boolean) => [
      '-c:v', 'libx264',
      '-preset', isDraft ? 'veryfast' : (process.env.NODE_ENV === 'production' ? 'veryfast' : 'fast'),
      '-threads', getFfmpegThreads(),
      '-crf', isDraft ? '22' : '18',
      '-maxrate', isDraft ? '8M' : '12M',
      '-bufsize', isDraft ? '12M' : '16M',
      '-profile:v', 'high',
      '-level', '4.2',
      '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-colorspace', 'bt709',
      '-vsync', 'cfr',
      '-g', '60',
      '-keyint_min', '60',
      '-c:a', 'aac',
      '-b:a', isDraft ? '192k' : '320k',
      '-ar', '48000',
      '-movflags', '+faststart'
    ]
  }
};

// Aliases
HARDWARE_ENCODER_CONFIGS['h264_qsv'] = HARDWARE_ENCODER_CONFIGS.qsv;
HARDWARE_ENCODER_CONFIGS['h264_mf'] = HARDWARE_ENCODER_CONFIGS.mf;
HARDWARE_ENCODER_CONFIGS['h264_nvenc'] = HARDWARE_ENCODER_CONFIGS.nvenc;
HARDWARE_ENCODER_CONFIGS['h264_videotoolbox'] = HARDWARE_ENCODER_CONFIGS.videotoolbox;
HARDWARE_ENCODER_CONFIGS['cpu'] = HARDWARE_ENCODER_CONFIGS.libx264;

export const DEFAULT_HW_ACCEL = process.env.EXCERPT_HW_ACCEL || (process.env.NODE_ENV === 'production' ? 'cpu' : 'qsv');

export const SILENCE_COMPRESSION_DEFAULTS = {
  minGapSec: 0.6,
  targetGapSec: 0.20,
  boundaryKeepSec: 0.10,
  noiseThresholdDb: -32,
};

const probeCache = new Map<string, boolean>();
let detectedBestEncoder: string | null = null;

function resolveFfmpegBinary(): string {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  return 'ffmpeg';
}

/**
 * Fast empirical probe checking if an FFmpeg encoder produces valid output on this host.
 */
export async function probeEncoderAvailable(encoderCodec: string, customFfmpegBin?: string): Promise<boolean> {
  const cached = probeCache.get(encoderCodec);
  if (cached !== undefined) return cached;

  const bin = customFfmpegBin || resolveFfmpegBinary();
  try {
    await execFileAsync(bin, [
      '-f', 'lavfi',
      '-i', 'testsrc=duration=1:size=64x64:rate=30',
      '-c:v', encoderCodec,
      '-frames:v', '1',
      '-f', 'null',
      '-'
    ], { timeout: 8000 });
    probeCache.set(encoderCodec, true);
    return true;
  } catch {
    probeCache.set(encoderCodec, false);
    return false;
  }
}

/**
 * Auto-detects the best hardware-accelerated video encoder available on the host machine.
 * Falls back to libx264 if no hardware acceleration is functional.
 */
export async function detectBestHardwareEncoder(customFfmpegBin?: string): Promise<string> {
  if (detectedBestEncoder) return detectedBestEncoder;

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    candidates.push('h264_qsv', 'h264_mf', 'h264_nvenc');
  } else if (process.platform === 'darwin') {
    candidates.push('h264_videotoolbox');
  } else {
    candidates.push('h264_nvenc', 'h264_qsv', 'h264_vaapi');
  }

  for (const candidate of candidates) {
    const isAvail = await probeEncoderAvailable(candidate, customFfmpegBin);
    if (isAvail) {
      detectedBestEncoder = candidate;
      return candidate;
    }
  }

  detectedBestEncoder = 'libx264';
  return 'libx264';
}

/**
 * Resets probe cache (useful for test suites or re-probing).
 */
export function resetEncoderProbeCache(): void {
  probeCache.clear();
  detectedBestEncoder = null;
}
