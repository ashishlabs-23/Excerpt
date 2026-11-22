/**
 * SyntheticMediaGenerator.ts — Pure In-Memory & Physical Synthetic Media Generator.
 *
 * Generates:
 *   1. Compliant in-memory binary ISO BMFF MP4 headers (ftyp, moov, mvhd, trak, mdat).
 *   2. Compliant 44-byte RIFF/WAVE PCM audio buffers with synthesized sine tones or silence.
 *   3. Typed MediaProbeData mocks for unit/contract tests (1080-1920, 1920-1080, 4K, silent, corrupt).
 *   4. Physical FFmpeg lavfi test media generation (testsrc + sine) in temp/ for physical video tests.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface MediaStreamInfo {
  codec: string;
  width?: number;
  height?: number;
  durationSec?: number;
  bitrate?: number;
  fps?: number;
  channels?: number;
  sampleRate?: number;
}

export interface MediaProbeData {
  filePath: string;
  fileSizeBytes: number;
  durationSec: number;
  videoStreams: MediaStreamInfo[];
  audioStreams: MediaStreamInfo[];
}

export interface Mp4HeaderOptions {
  durationSec?: number;
  width?: number;
  height?: number;
  timescale?: number;
  includeMdat?: boolean;
  mdatPayloadSize?: number;
}

export interface WavOptions {
  durationSec?: number;
  sampleRate?: number;
  channels?: number;
  frequencyHz?: number;
  isSilent?: boolean;
}

export class SyntheticMediaGenerator {
  /**
   * Generates a compliant binary MP4 container buffer in memory.
   * Includes valid 'ftyp' box, 'moov' box with 'mvhd' header, and optional 'mdat' box.
   */
  public static generateMp4Buffer(options: Mp4HeaderOptions = {}): Buffer {
    const durationSec = options.durationSec ?? 10.0;
    const timescale = options.timescale ?? 1000;
    const durationUnits = Math.round(durationSec * timescale);
    const includeMdat = options.includeMdat ?? true;
    const mdatPayloadSize = options.mdatPayloadSize ?? 128;

    // 1. ftyp box
    // Total size = 28 bytes
    // [4 bytes length: 28][4 bytes 'ftyp'][4 bytes major_brand: 'isom'][4 bytes minor_version: 0x00000200][12 bytes compatible_brands: 'isom', 'iso2', 'mp41']
    const ftypBuffer = Buffer.alloc(28);
    ftypBuffer.writeUInt32BE(28, 0);
    ftypBuffer.write('ftyp', 4, 'ascii');
    ftypBuffer.write('isom', 8, 'ascii');
    ftypBuffer.writeUInt32BE(0x00000200, 12);
    ftypBuffer.write('isom', 16, 'ascii');
    ftypBuffer.write('iso2', 20, 'ascii');
    ftypBuffer.write('mp41', 24, 'ascii');

    // 2. mvhd box (Movie Header Box)
    // FullBox version 0: 108 bytes
    const mvhdBuffer = Buffer.alloc(108);
    mvhdBuffer.writeUInt32BE(108, 0); // size
    mvhdBuffer.write('mvhd', 4, 'ascii');
    mvhdBuffer.writeUInt8(0, 8); // version 0
    mvhdBuffer.writeUIntBE(0, 9, 3); // flags 0
    mvhdBuffer.writeUInt32BE(0, 12); // creation_time
    mvhdBuffer.writeUInt32BE(0, 16); // modification_time
    mvhdBuffer.writeUInt32BE(timescale, 20); // timescale
    mvhdBuffer.writeUInt32BE(durationUnits, 24); // duration
    mvhdBuffer.writeInt32BE(0x00010000, 28); // preferred_rate (1.0)
    mvhdBuffer.writeInt16BE(0x0100, 32); // preferred_volume (1.0)
    // 34-44: reserved (10 bytes) = 0
    // 44-80: matrix structure (36 bytes unity matrix)
    mvhdBuffer.writeInt32BE(0x00010000, 44); // 1.0
    mvhdBuffer.writeInt32BE(0x00010000, 60); // 1.0
    mvhdBuffer.writeInt32BE(0x40000000, 80); // 1.0
    // 84-104: pre-defined (24 bytes) = 0
    mvhdBuffer.writeUInt32BE(2, 104); // next_track_ID = 2

    // 3. moov box wrapping mvhd
    const moovSize = 8 + mvhdBuffer.length;
    const moovBuffer = Buffer.alloc(moovSize);
    moovBuffer.writeUInt32BE(moovSize, 0);
    moovBuffer.write('moov', 4, 'ascii');
    mvhdBuffer.copy(moovBuffer, 8);

    // 4. optional mdat box
    let mdatBuffer: Buffer = Buffer.alloc(0);
    if (includeMdat) {
      const mdatSize = 8 + mdatPayloadSize;
      mdatBuffer = Buffer.alloc(mdatSize);
      mdatBuffer.writeUInt32BE(mdatSize, 0);
      mdatBuffer.write('mdat', 4, 'ascii');
      for (let i = 8; i < mdatSize; i++) {
        mdatBuffer[i] = (i * 37) & 0xff; // deterministic pseudo-payload
      }
    }

    return Buffer.concat([ftypBuffer, moovBuffer, mdatBuffer]);
  }

  /**
   * Generates a compliant 44-byte RIFF/WAVE PCM audio buffer in memory.
   */
  public static generateWavBuffer(options: WavOptions = {}): Buffer {
    const durationSec = options.durationSec ?? 1.0;
    const sampleRate = options.sampleRate ?? 48000;
    const channels = options.channels ?? 2;
    const freq = options.frequencyHz ?? 440;
    const isSilent = options.isSilent ?? false;
    const bitsPerSample = 16;
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = channels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;

    const totalSamples = Math.floor(sampleRate * durationSec);
    const dataSize = totalSamples * blockAlign;
    const totalFileSize = 44 + dataSize;

    const buffer = Buffer.alloc(totalFileSize);

    // RIFF chunk descriptor
    buffer.write('RIFF', 0, 'ascii');
    buffer.writeUInt32LE(totalFileSize - 8, 4);
    buffer.write('WAVE', 8, 'ascii');

    // "fmt " sub-chunk
    buffer.write('fmt ', 12, 'ascii');
    buffer.writeUInt32LE(16, 16); // Subchunk1Size for PCM
    buffer.writeUInt16LE(1, 20); // AudioFormat: 1 (PCM)
    buffer.writeUInt16LE(channels, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(byteRate, 28);
    buffer.writeUInt16LE(blockAlign, 32);
    buffer.writeUInt16LE(bitsPerSample, 34);

    // "data" sub-chunk
    buffer.write('data', 36, 'ascii');
    buffer.writeUInt32LE(dataSize, 40);

    // Write samples
    let offset = 44;
    for (let i = 0; i < totalSamples; i++) {
      let sampleVal = 0;
      if (!isSilent) {
        const t = i / sampleRate;
        const amplitude = 0.5; // -6 dBFS
        sampleVal = Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * freq * t));
      }

      for (let ch = 0; ch < channels; ch++) {
        buffer.writeInt16LE(sampleVal, offset);
        offset += 2;
      }
    }

    return buffer;
  }

  /**
   * Returns standard, type-compliant MediaProbeData fixtures.
   */
  public static generateMediaProbeData(type: '1080-1920' | '1920-1080' | '4k' | 'silent' | 'corrupt' | 'draft', overrides?: Partial<MediaProbeData>): MediaProbeData {
    let base: MediaProbeData;

    switch (type) {
      case '1080-1920':
        base = {
          filePath: '/virtual/storage/clip_vertical_1080x1920.mp4',
          fileSizeBytes: 24_500_000,
          durationSec: 30.0,
          videoStreams: [
            {
              codec: 'h264',
              width: 1080,
              height: 1920,
              durationSec: 30.0,
              bitrate: 6_000_000,
              fps: 30.0,
            },
          ],
          audioStreams: [
            {
              codec: 'aac',
              channels: 2,
              sampleRate: 48000,
              durationSec: 30.0,
              bitrate: 192_000,
            },
          ],
        };
        break;

      case '1920-1080':
        base = {
          filePath: '/virtual/storage/clip_landscape_1920x1080.mp4',
          fileSizeBytes: 28_000_000,
          durationSec: 30.0,
          videoStreams: [
            {
              codec: 'h264',
              width: 1920,
              height: 1080,
              durationSec: 30.0,
              bitrate: 7_200_000,
              fps: 30.0,
            },
          ],
          audioStreams: [
            {
              codec: 'aac',
              channels: 2,
              sampleRate: 48000,
              durationSec: 30.0,
              bitrate: 192_000,
            },
          ],
        };
        break;

      case '4k':
        base = {
          filePath: '/virtual/storage/clip_4k_source.mp4',
          fileSizeBytes: 120_000_000,
          durationSec: 45.0,
          videoStreams: [
            {
              codec: 'h264',
              width: 3840,
              height: 2160,
              durationSec: 45.0,
              bitrate: 21_000_000,
              fps: 60.0,
            },
          ],
          audioStreams: [
            {
              codec: 'aac',
              channels: 2,
              sampleRate: 48000,
              durationSec: 45.0,
              bitrate: 320_000,
            },
          ],
        };
        break;

      case 'silent':
        base = {
          filePath: '/virtual/storage/clip_silent.mp4',
          fileSizeBytes: 15_000_000,
          durationSec: 20.0,
          videoStreams: [
            {
              codec: 'h264',
              width: 1080,
              height: 1920,
              durationSec: 20.0,
              bitrate: 6_000_000,
              fps: 30.0,
            },
          ],
          audioStreams: [], // Zero audio streams
        };
        break;

      case 'draft':
        base = {
          filePath: '/virtual/storage/clip_draft_fast.mp4',
          fileSizeBytes: 8_000_000,
          durationSec: 15.0,
          videoStreams: [
            {
              codec: 'h264',
              width: 1080,
              height: 1920,
              durationSec: 15.0,
              bitrate: 4_000_000,
              fps: 30.0,
            },
          ],
          audioStreams: [
            {
              codec: 'aac',
              channels: 2,
              sampleRate: 44100,
              durationSec: 15.0,
              bitrate: 128_000,
            },
          ],
        };
        break;

      case 'corrupt':
      default:
        base = {
          filePath: '/virtual/storage/corrupt_header.mp4',
          fileSizeBytes: 12,
          durationSec: 0,
          videoStreams: [],
          audioStreams: [],
        };
        break;
    }

    return { ...base, ...overrides };
  }

  /**
   * Physical FFmpeg media generator using lavfi (testsrc + sine).
   * Generates real MP4 videos in temp/ for physical disk/seek/probe integration tests.
   */
  public static async generatePhysicalVideoLavfi(
    outputPath: string,
    options: {
      durationSec?: number;
      width?: number;
      height?: number;
      fps?: number;
      audioFreq?: number;
    } = {}
  ): Promise<string> {
    const duration = options.durationSec ?? 3;
    const width = options.width ?? 640;
    const height = options.height ?? 360;
    const fps = options.fps ?? 25;
    const freq = options.audioFreq ?? 440;

    const absOutput = path.resolve(outputPath);
    const parentDir = path.dirname(absOutput);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const args = [
      '-f', 'lavfi', '-i', `testsrc=duration=${duration}:size=${width}x${height}:rate=${fps}`,
      '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${duration}`,
      '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', absOutput,
    ];

    return new Promise((resolve, reject) => {
      execFile('ffmpeg', args, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`FFmpeg lavfi generation failed: ${error.message}\n${stderr}`));
        } else {
          resolve(absOutput);
        }
      });
    });
  }
}
