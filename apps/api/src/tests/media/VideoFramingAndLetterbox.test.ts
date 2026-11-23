import path from 'path';
import fs from 'fs';
import { execFile } from 'child_process';
import util from 'util';
import { VideoProcessor, getBinaryPath, isLandscapeAspect } from '../../services/videoProcessor';
import { CaptionService } from '../../services/captionService';
import { KineticCaptionGenerator } from '../../services/kineticCaptionGenerator';

const execFileAsync = util.promisify(execFile);

describe('Video Framing and Letterbox Dual-Mode Verification (R1 & R2)', () => {
  const tempDir = path.join(__dirname, '../../../../temp/framing_letterbox_test');
  const landscapeVideoPath = path.join(tempDir, 'source_landscape.mp4');
  const verticalVideoPath = path.join(tempDir, 'source_vertical.mp4');

  const ffmpegBin = getBinaryPath('ffmpeg');
  const ffprobeBin = getBinaryPath('ffprobe');
  const processor = new VideoProcessor();
  const captionService = new CaptionService();
  const kineticGenerator = new KineticCaptionGenerator();

  beforeAll(async () => {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    // Generate synthetic 3-second 16:9 test video (640x360)
    await execFileAsync(ffmpegBin, [
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', landscapeVideoPath
    ]);

    // Generate synthetic 3-second 9:16 test video (360x640)
    await execFileAsync(ffmpegBin, [
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=360x640:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', '-pix_fmt', 'yuv420p',
      '-y', verticalVideoPath
    ]);
  }, 35000);

  afterAll(() => {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {}
  });

  describe('R1: Uncropped 1920x1080 Landscape Output Verification', () => {
    test('isLandscapeAspect correctly identifies 16:9 and 1920-1080 formats', () => {
      expect(isLandscapeAspect('16:9')).toBe(true);
      expect(isLandscapeAspect('1920-1080')).toBe(true);
      expect(isLandscapeAspect('9:16')).toBe(false);
      expect(isLandscapeAspect('1080-1920')).toBe(false);
      expect(isLandscapeAspect('1:1')).toBe(false);
      expect(isLandscapeAspect(undefined)).toBe(false);
    });

    test('buildCropFilter with targetAspect 16:9 yields uncropped widescreen filter', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        undefined,
        '16:9',
        'widescreen'
      );

      expect(cropPlan.mode).toBe('widescreen_preserve');
      expect(cropPlan.xExpression).toBe('0');
      expect(cropPlan.yExpression).toBe('0');
      expect(cropFilter).toBe(
        'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
      // Guarantee zero cropping or vertical scale
      expect(cropFilter).not.toContain('crop=');
      expect(cropFilter).not.toContain('1080:1920');
      expect(cropFilter).not.toContain('1080:608');
    });

    test('buildCropFilter with targetAspect 1920-1080 yields uncropped widescreen filter', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        undefined,
        '1920-1080',
        'widescreen'
      );

      expect(cropPlan.mode).toBe('widescreen_preserve');
      expect(cropFilter).toBe(
        'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
      expect(cropFilter).not.toContain('crop=');
    });

    test('buildCropFilter prioritizes widescreen 16:9 over kinematicCropPlan', async () => {
      const dummyKinematicPlan = {
        kinematicFilter: 'crop=1080:1920:100:0',
        content_type: 'single_speaker',
      };

      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        dummyKinematicPlan,
        '16:9',
        'smart_crop'
      );

      // Must NOT use kinematic filter when 16:9 is requested
      expect(cropPlan.mode).toBe('widescreen_preserve');
      expect(cropFilter).not.toContain('crop=1080:1920');
      expect(cropFilter).toBe(
        'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
    });

    test('buildCropFilter prioritizes widescreen 16:9 over fit_headline framingMode', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        undefined,
        '16:9',
        'fit_headline'
      );

      expect(cropPlan.mode).toBe('widescreen_preserve');
      expect(cropFilter).toBe(
        'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
    });

    test('buildCropFilter for 16:9 on vertical input yields widescreen_ambient_blur', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        verticalVideoPath,
        0,
        3,
        undefined,
        '16:9',
        'widescreen'
      );

      expect(cropPlan.mode).toBe('widescreen_ambient_blur');
      expect(cropFilter).toContain('scale=1920:1080:flags=bicubic,boxblur=25:5[blurred]');
      expect(cropFilter).toContain('scale=-2:1080:flags=lanczos[sharp]');
    });

    test('ASS caption generation for 16:9 landscape positions subtitles at bottom safe zone', () => {
      const assPath = path.join(tempDir, 'subs-landscape.ass');
      const sampleWords = [
        { start: 0.2, end: 1.0, word: 'FULL' },
        { start: 1.1, end: 2.0, word: 'WIDESCREEN' },
      ];

      kineticGenerator.generateASS(sampleWords, assPath, 'submagic', 3.0, {
        aspectRatio: '16:9',
        framingMode: 'widescreen',
      });

      const assContent = fs.readFileSync(assPath, 'utf-8');
      expect(assContent).toContain('PlayResX: 1920');
      expect(assContent).toContain('PlayResY: 1080');
      // Style: Default line has MarginV = 90
      expect(assContent).toMatch(/Style: Default,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,2,[^,\n]+,[^,\n]+,90,1/);
      // TopHeadline should not be emitted
      expect(assContent).not.toContain('Dialogue: 0,0:00:00.00');
    });
  });

  describe('R2: 1080x1920 Vertical Output Modes Verification', () => {
    test('Mode A: Kinematic / smart_crop produces vertical reframed output', async () => {
      const kinematicCropPlan = {
        kinematicFilter: 'crop=1080:1920:kinematic:0',
      };

      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        kinematicCropPlan,
        '9:16',
        'smart_crop'
      );

      expect(cropPlan.mode).toBe('kinematic_autoflip');
      expect(cropFilter).toBe('crop=1080:1920:kinematic:0');
    });

    test('Mode A: smart_crop ASS subtitles default to MarginV 380', () => {
      const assPath = path.join(tempDir, 'subs-smartcrop.ass');
      const sampleWords = [
        { start: 0.2, end: 1.0, word: 'SMART' },
        { start: 1.1, end: 2.0, word: 'CROP' },
      ];

      kineticGenerator.generateASS(sampleWords, assPath, 'submagic', 3.0, {
        aspectRatio: '9:16',
        framingMode: 'smart_crop',
      });

      const assContent = fs.readFileSync(assPath, 'utf-8');
      expect(assContent).toContain('PlayResX: 1080');
      expect(assContent).toContain('PlayResY: 1920');
      // Style: Default line has MarginV = 380
      expect(assContent).toMatch(/Style: Default,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,2,[^,\n]+,[^,\n]+,380,1/);
    });

    test('Mode B: fit_letterbox buildCropFilter produces 1080x608 video centered in 1080x1920 canvas', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        undefined,
        '9:16',
        'fit_letterbox'
      );

      expect(cropPlan.mode).toBe('fit_letterbox');
      expect(cropPlan.xExpression).toBe('0');
      expect(cropPlan.yExpression).toBe('0');
      expect(cropFilter).toBe(
        'scale=1080:608:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
    });

    test('Mode B: fit_letterbox with aspectRatio 1080-1920 produces letterbox filter', async () => {
      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        landscapeVideoPath,
        0,
        3,
        undefined,
        '1080-1920',
        'fit_letterbox'
      );

      expect(cropPlan.mode).toBe('fit_letterbox');
      expect(cropFilter).toBe(
        'scale=1080:608:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
      );
    });

    test('Mode B: fit_letterbox ASS subtitles are positioned in bottom black bar zone (MarginV 320) and suppress TopHeadline', () => {
      const assPath = path.join(tempDir, 'subs-letterbox.ass');
      const sampleWords = [
        { start: 0.2, end: 1.0, word: 'TO' },
        { start: 1.0, end: 1.5, word: 'SHOWCASE' },
        { start: 1.5, end: 2.0, word: 'HORIZONTAL' },
        { start: 2.0, end: 2.8, word: 'VIDEO' },
      ];

      kineticGenerator.generateASS(sampleWords, assPath, 'submagic', 3.0, {
        aspectRatio: '9:16',
        framingMode: 'fit_letterbox',
        headlineText: 'SHOULD NOT APPEAR IN FIT LETTERBOX',
      });

      const assContent = fs.readFileSync(assPath, 'utf-8');
      expect(assContent).toContain('PlayResX: 1080');
      expect(assContent).toContain('PlayResY: 1920');
      // Style: Default line has MarginV = 320 (places subtitle baseline inside lower black bar at Y ≈ 1600)
      expect(assContent).toMatch(/Style: Default,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,2,[^,\n]+,[^,\n]+,320,1/);
      // TopHeadline dialogue MUST NOT be emitted for fit_letterbox mode
      expect(assContent).not.toContain('TopHeadline');
      expect(assContent).not.toContain('SHOULD NOT APPEAR');
    });

    test('fit_headline mode preserves top headline when explicitly requested', () => {
      const assPath = path.join(tempDir, 'subs-headline.ass');
      const sampleWords = [
        { start: 0.2, end: 1.0, word: 'MEME' },
        { start: 1.1, end: 2.0, word: 'CARD' },
      ];

      kineticGenerator.generateASS(sampleWords, assPath, 'submagic', 3.0, {
        aspectRatio: '9:16',
        framingMode: 'fit_headline',
        headlineText: 'VIRAL HOOK HEADLINE',
      });

      const assContent = fs.readFileSync(assPath, 'utf-8');
      expect(assContent).toContain('PlayResX: 1080');
      expect(assContent).toContain('PlayResY: 1920');
      // Style: Default line has MarginV = 240
      expect(assContent).toMatch(/Style: Default,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,2,[^,\n]+,[^,\n]+,240,1/);
      // TopHeadline dialogue IS emitted for fit_headline
      expect(assContent).toContain('TopHeadline');
      expect(assContent).toContain('VIRAL HOOK HEADLINE');
    });
  });

  describe('Single-Pass Render and Geometry Probe Verification', () => {
    test('renderSinglePassClip with 16:9 produces exactly 1920x1080 output', async () => {
      const outPath = path.join(tempDir, 'out_16_9_render.mp4');

      await processor.renderSinglePassClip({
        inputPath: landscapeVideoPath,
        outputPath: outPath,
        start: 0,
        duration: 2,
        aspectRatio: '16:9',
        framingMode: 'widescreen',
      });

      expect(fs.existsSync(outPath)).toBe(true);

      const probeResult = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=p=0',
        outPath
      ]);

      const [width, height] = probeResult.stdout.trim().split(',').map(Number);
      expect(width).toBe(1920);
      expect(height).toBe(1080);
    }, 30000);

    test('renderSinglePassClip with fit_letterbox produces exactly 1080x1920 output', async () => {
      const outPath = path.join(tempDir, 'out_letterbox_render.mp4');

      await processor.renderSinglePassClip({
        inputPath: landscapeVideoPath,
        outputPath: outPath,
        start: 0,
        duration: 2,
        aspectRatio: '9:16',
        framingMode: 'fit_letterbox',
      });

      expect(fs.existsSync(outPath)).toBe(true);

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
    }, 30000);

    test('exportCustomClip in 16:9 produces uncropped 1920x1080 output', async () => {
      const outPath = path.join(tempDir, 'out_custom_16_9.mp4');

      await processor.exportCustomClip(landscapeVideoPath, outPath, {
        startSec: 0,
        endSec: 2,
        aspectRatio: '16:9',
        framingMode: 'widescreen',
        cropOffsetPercent: 25, // Should be ignored on landscape
      });

      expect(fs.existsSync(outPath)).toBe(true);

      const probeResult = await execFileAsync(ffprobeBin, [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=p=0',
        outPath
      ]);

      const [width, height] = probeResult.stdout.trim().split(',').map(Number);
      expect(width).toBe(1920);
      expect(height).toBe(1080);
    }, 30000);

    test('exportCustomClip in fit_letterbox produces 1080x1920 letterboxed output', async () => {
      const outPath = path.join(tempDir, 'out_custom_letterbox.mp4');

      await processor.exportCustomClip(landscapeVideoPath, outPath, {
        startSec: 0,
        endSec: 2,
        aspectRatio: '9:16',
        framingMode: 'fit_letterbox',
      });

      expect(fs.existsSync(outPath)).toBe(true);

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
    }, 30000);
  });
});
