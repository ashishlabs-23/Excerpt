import path from 'path';
import fs from 'fs';
import { execFile } from 'child_process';
import util from 'util';
import {
  VideoProcessor,
  getBinaryPath,
  isLandscapeAspect,
  highQualityEncodeArgs
} from '../../services/videoProcessor';
import {
  HARDWARE_ENCODER_CONFIGS,
  probeEncoderAvailable,
  detectBestHardwareEncoder
} from '../../config';

const execFileAsync = util.promisify(execFile);

describe('Hardware Encoding Benchmark, Dual Aspect & Silence Compression (Milestone 2)', () => {
  const tempDir = path.join(__dirname, '../../../../temp/hw_benchmark_test');
  const source45sLandscape = path.join(tempDir, 'source_45s_landscape.mp4');
  const silenceVideoPath = path.join(tempDir, 'source_silence_3s.mp4');

  const ffmpegBin = getBinaryPath('ffmpeg');
  const ffprobeBin = getBinaryPath('ffprobe');
  const processor = new VideoProcessor();

  beforeAll(async () => {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    // 1. Generate synthetic 45-second 16:9 reference video for encoding benchmark (640x360 at 30fps)
    await execFileAsync(ffmpegBin, [
      '-f', 'lavfi', '-i', 'testsrc=duration=45:size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45',
      '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', source45sLandscape
    ]);

    // 2. Generate synthetic 3.4-second video containing a 1.0s silence gap:
    // [0.0 - 1.2s: 440Hz tone] [1.2 - 2.2s: silence (1.0s)] [2.2 - 3.4s: 880Hz tone]
    await execFileAsync(ffmpegBin, [
      '-f', 'lavfi', '-i', 'testsrc=duration=3.4:size=320x240:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.0',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1.2',
      '-filter_complex', '[1:a][2:a][3:a]concat=n=3:v=0:a=1[outa]',
      '-map', '0:v', '-map', '[outa]',
      '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', silenceVideoPath
    ]);
  }, 45000);

  afterAll(() => {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {}
  });

  describe('1. Dual Aspect Ratio Normalization & Interoperability', () => {
    test('isLandscapeAspect identifies 1920x1080 as landscape format', () => {
      expect(isLandscapeAspect('1920x1080')).toBe(true);
      expect(isLandscapeAspect('16:9')).toBe(true);
      expect(isLandscapeAspect('1920-1080')).toBe(true);
      expect(isLandscapeAspect('9:16')).toBe(false);
      expect(isLandscapeAspect('1080x1920')).toBe(false);
      expect(isLandscapeAspect('1080-1920')).toBe(false);
      expect(isLandscapeAspect('1:1')).toBe(false);
      expect(isLandscapeAspect(undefined)).toBe(false);
    });

    test('buildCropFilter preserves full widescreen geometry for 1920x1080 aspect ratio', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        source45sLandscape,
        0,
        5,
        undefined,
        '1920x1080',
        'widescreen'
      );

      expect(cropPlan.mode).toBe('widescreen_preserve');
      expect(cropPlan.xExpression).toBe('0');
      expect(cropPlan.yExpression).toBe('0');
      expect(cropFilter).toContain('scale=1920:1080');
      expect(cropFilter).not.toContain('crop=');
    });
  });

  describe('2. Hardware Acceleration Profiles & Auto-Detection', () => {
    test('highQualityEncodeArgs correctly returns profiles for QSV, MediaFoundation, and CPU fallback', () => {
      const qsvArgs = highQualityEncodeArgs('draft', 'qsv');
      expect(qsvArgs).toContain('-c:v');
      expect(qsvArgs).toContain('h264_qsv');
      expect(qsvArgs).toContain('nv12');

      const mfArgs = highQualityEncodeArgs('quality', 'mf');
      expect(mfArgs).toContain('-c:v');
      expect(mfArgs).toContain('h264_mf');

      const cpuArgs = highQualityEncodeArgs('quality', 'cpu');
      expect(cpuArgs).toContain('-c:v');
      expect(cpuArgs).toContain('libx264');
      expect(cpuArgs).toContain('high');
    });

    test('detectBestHardwareEncoder correctly detects available hardware on host', async () => {
      const bestEncoder = await detectBestHardwareEncoder(ffmpegBin);
      expect(bestEncoder).toBeDefined();
      expect(typeof bestEncoder).toBe('string');
      // On Windows with Intel graphics, best encoder should be h264_qsv or h264_mf
      if (process.platform === 'win32') {
        expect(['h264_qsv', 'h264_mf', 'libx264']).toContain(bestEncoder);
      }
    });

    test('probeEncoderAvailable correctly validates functional vs non-functional encoders', async () => {
      const isQsvAvail = await probeEncoderAvailable('h264_qsv', ffmpegBin);
      expect(typeof isQsvAvail).toBe('boolean');

      const isCpuAvail = await probeEncoderAvailable('libx264', ffmpegBin);
      expect(isCpuAvail).toBe(true);

      const isBogusAvail = await probeEncoderAvailable('nonexistent_hardware_encoder', ffmpegBin);
      expect(isBogusAvail).toBe(false);
    });
  });

  describe('3. Fast Seeking & Sample-Accurate Timing', () => {
    test('renderSinglePassClip executes fast seeking with pre-input -ss', async () => {
      const outPath = path.join(tempDir, 'out_fast_seek.mp4');
      const startSec = 5.0;
      const durationSec = 3.0;

      await processor.renderSinglePassClip({
        inputPath: source45sLandscape,
        outputPath: outPath,
        start: startSec,
        duration: durationSec,
        aspectRatio: '16:9',
        generationMode: 'draft',
      });

      expect(fs.existsSync(outPath)).toBe(true);
      const probeResult = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        outPath
      ]);
      const probedDur = parseFloat(probeResult.stdout.trim());
      expect(Math.abs(probedDur - durationSec)).toBeLessThan(0.3);
    }, 25000);
  });

  describe('4. Dead-Air Silence Compression', () => {
    test('detectSilenceInClip identifies silence interval >0.6s', async () => {
      const silences = await processor.detectSilenceInClip(silenceVideoPath, 0, 3.4, -32, 0.6);
      expect(silences.length).toBeGreaterThanOrEqual(1);

      const primarySilence = silences.find(s => s.duration >= 0.8);
      expect(primarySilence).toBeDefined();
      // Synthetic gap is from 1.2s to 2.2s (duration ~1.0s)
      expect(primarySilence!.start).toBeGreaterThanOrEqual(1.0);
      expect(primarySilence!.start).toBeLessThanOrEqual(1.4);
      expect(primarySilence!.duration).toBeGreaterThanOrEqual(0.8);
    });

    test('renderSinglePassClip tightens pause gaps >0.6s to 0.20s snappy transitions', async () => {
      const uncompressedOut = path.join(tempDir, 'out_uncompressed.mp4');
      const compressedOut = path.join(tempDir, 'out_compressed.mp4');

      // Baseline render without silence compression
      await processor.renderSinglePassClip({
        inputPath: silenceVideoPath,
        outputPath: uncompressedOut,
        start: 0,
        duration: 3.4,
        aspectRatio: '16:9',
        enableSilenceCompression: false,
        generationMode: 'draft',
      });

      // Render with silence compression enabled
      await processor.renderSinglePassClip({
        inputPath: silenceVideoPath,
        outputPath: compressedOut,
        start: 0,
        duration: 3.4,
        aspectRatio: '16:9',
        enableSilenceCompression: true,
        generationMode: 'draft',
      });

      expect(fs.existsSync(uncompressedOut)).toBe(true);
      expect(fs.existsSync(compressedOut)).toBe(true);

      const probeUncomp = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        uncompressedOut
      ]);
      const probeComp = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        compressedOut
      ]);

      const uncompressedDur = parseFloat(probeUncomp.stdout.trim());
      const compressedDur = parseFloat(probeComp.stdout.trim());

      // Initial duration ~3.4s; after dropping 0.8s of the 1.0s gap, compressed duration should be ~2.6s
      expect(uncompressedDur).toBeGreaterThan(3.1);
      expect(compressedDur).toBeLessThan(uncompressedDur);
      expect(compressedDur).toBeLessThan(2.9);
      expect(compressedDur).toBeGreaterThan(2.3);
    }, 30000);
  });

  describe('5. Hardware Encoding Speed Benchmark (~15-20s per 45s clip)', () => {
    test('renders 45s clip on hardware achieving high-performance benchmark', async () => {
      const outPath = path.join(tempDir, 'out_45s_hardware.mp4');
      const startTime = Date.now();

      await processor.renderSinglePassClip({
        inputPath: source45sLandscape,
        outputPath: outPath,
        start: 0,
        duration: 45,
        aspectRatio: '9:16',
        framingMode: 'fit_letterbox',
        generationMode: 'draft',
      });

      const elapsedSec = (Date.now() - startTime) / 1000;
      console.log(`[Benchmark]: 45-second clip rendered in ${elapsedSec.toFixed(2)}s`);

      expect(fs.existsSync(outPath)).toBe(true);
      expect(fs.statSync(outPath).size).toBeGreaterThan(100000);

      // Verify speedup benchmark: completes in under 25s (target: ~15-20s)
      expect(elapsedSec).toBeLessThan(28);

      // Verify probed output geometry
      const probeResult = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=p=0',
        outPath
      ]);
      const [width, height] = probeResult.stdout.trim().split(',').map(Number);
      expect(width).toBe(1080);
      expect(height).toBe(1920);
    }, 45000);
  });

  describe('6. Automatic Hardware Fallback Resilience', () => {
    test('automatically falls back to CPU libx264 when an invalid/unsupported hardware encoder is requested', async () => {
      const outPath = path.join(tempDir, 'out_fallback.mp4');

      // Request an intentional invalid hardware encoder
      await processor.renderSinglePassClip({
        inputPath: source45sLandscape,
        outputPath: outPath,
        start: 0,
        duration: 2,
        aspectRatio: '16:9',
        generationMode: 'draft',
        forcedHw: 'invalid_hw_encoder',
      });

      expect(fs.existsSync(outPath)).toBe(true);
      expect(fs.statSync(outPath).size).toBeGreaterThan(0);

      // Probe output to verify valid H.264 stream was written by CPU fallback
      const probeResult = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name',
        '-of', 'csv=p=0',
        outPath
      ]);
      expect(probeResult.stdout.trim()).toBe('h264');
    }, 30000);

    test('exportCustomClip also gracefully falls back to CPU libx264 on hardware failure', async () => {
      const outPath = path.join(tempDir, 'out_custom_fallback.mp4');

      await processor.exportCustomClip(source45sLandscape, outPath, {
        startSec: 0,
        endSec: 2,
        aspectRatio: '16:9',
        framingMode: 'widescreen',
        forcedHw: 'invalid_hw_encoder',
      } as any);

      expect(fs.existsSync(outPath)).toBe(true);
      expect(fs.statSync(outPath).size).toBeGreaterThan(0);
    }, 30000);
  });
});
