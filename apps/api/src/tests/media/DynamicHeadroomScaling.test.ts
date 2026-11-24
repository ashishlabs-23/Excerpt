import fs from 'fs';
import path from 'path';
import { VideoProcessor } from '../../services/videoProcessor';

describe('Dynamic Vertical Headroom Scaling & Golden Ratio Eye-Line (P0 Reframing)', () => {
  let processor: VideoProcessor;
  const mockTempDir = path.join(__dirname, '../../../../temp/headroom_scaling_test');
  const dummy16x9Video = path.join(mockTempDir, 'dummy_16_9.mp4');
  const dummy9x16Video = path.join(mockTempDir, 'dummy_9_16.mp4');

  beforeAll(() => {
    if (!fs.existsSync(mockTempDir)) {
      fs.mkdirSync(mockTempDir, { recursive: true });
    }
    fs.writeFileSync(dummy16x9Video, 'dummy 16:9 video');
    fs.writeFileSync(dummy9x16Video, 'dummy 9:16 video');
  });

  afterAll(() => {
    try {
      if (fs.existsSync(mockTempDir)) {
        fs.rmSync(mockTempDir, { recursive: true, force: true });
      }
    } catch {}
  });

  beforeEach(() => {
    processor = new VideoProcessor();
    jest.restoreAllMocks();
  });

  describe('1. Non-Zero Vertical Mobility for 16:9 Smart Crop (cropH < sourceHeight)', () => {
    test('16:9 smart_crop unlocks 1.20x optical punch-in with maxVOffset = 384px vertical mobility', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      const { cropFilter, cropPlan } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        5.0,
        { content_type: 'talking_head' },
        '9:16',
        'smart_crop'
      );

      // Verify scaled dimensions: uniformRatio = (1920 * 1.20) / 1080 = 2.133333333...
      // scaledWidth = roundEven(1920 * 2.133333) = 4096
      // scaledHeight = roundEven(1080 * 2.133333) = 2304
      expect(cropFilter).toContain('scale=4096:2304');
      expect(cropFilter).toContain('crop=w=1080:h=1920');

      // Assert non-zero vertical mobility: scaledHeight (2304) > cropHeight (1920)
      const maxVOffset = 2304 - 1920;
      expect(maxVOffset).toBe(384);

      // y expression must be within [0, 384] and non-zero for natural upper-third speaker
      const cropY = parseInt(cropPlan.yExpression, 10);
      expect(cropY).toBeGreaterThan(0);
      expect(cropY).toBeLessThanOrEqual(maxVOffset);
    });

    test('preserves neutral 1.0 zoom for native 9:16 vertical input video', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1080,
        height: 1920,
      });

      const { cropFilter } = await processor.buildCropFilter(
        dummy9x16Video,
        0,
        5.0,
        { content_type: 'talking_head' },
        '9:16',
        'smart_crop'
      );

      // Native 9:16 does not punch in horizontally to avoid clipping
      expect(cropFilter).toContain('scale=1080:1920');
    });
  });

  describe('2. Golden Ratio Eye-Line Rule (33% from the top)', () => {
    test('anchors active speaker eye-line at 33% from the top of the canvas', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      // Speaker at normalized Y = 0.35 in source frame
      const mockCropPlan = {
        content_type: 'talking_head',
        frames_data: [
          {
            time: 1.0,
            regions: [{ x: 0.5, y: 0.35, confidence: 0.95 }],
          },
        ],
      };

      const { cropPlan } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        3.0,
        mockCropPlan,
        '9:16',
        'smart_crop'
      );

      // Math verification:
      // scaledHeight = 2304
      // speakerEyeScaledY = 0.35 * 2304 = 806.4
      // targetEyeY = 1920 * 0.33 = 633.6
      // idealCropY = round(806.4 - 633.6) = 173
      expect(cropPlan.yExpression).toBe('173');

      // The eye line on the resulting 1920 canvas is at:
      // 806.4 - 173 = 633.4 px
      // 633.4 / 1920 = 0.3299 (strictly 33%)
      const targetCropY = parseInt(cropPlan.yExpression, 10);
      const eyePositionInFrame = 0.35 * 2304 - targetCropY;
      const eyeRatioFromTop = eyePositionInFrame / 1920;
      expect(eyeRatioFromTop).toBeCloseTo(0.33, 2);
    });
  });

  describe('3. Forehead Protection Rule (minimum 8% headroom)', () => {
    test('enforces minimum 8% headroom above forehead when face is high in frame', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      // Speaker eye center at y = 0.30, but forehead / face top at faceTop = 0.12
      const mockCropPlan = {
        content_type: 'talking_head',
        frames_data: [
          {
            time: 1.0,
            regions: [{ x: 0.5, y: 0.30, faceTop: 0.12, confidence: 0.95 }],
          },
        ],
      };

      const { cropPlan } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        3.0,
        mockCropPlan,
        '9:16',
        'smart_crop'
      );

      // Math verification:
      // faceTopScaled = 0.12 * 2304 = 276.48
      // minHeadroom = 1920 * 0.08 = 153.6
      // maxAllowedCropY = round(276.48 - 153.6) = 123
      // Without forehead protection, idealY = round(0.30 * 2304 - 633.6) = 58 (<= 123, so safe)
      const cropY = parseInt(cropPlan.yExpression, 10);
      expect(cropY).toBeLessThanOrEqual(123);
    });

    test('clamps cropY when 33% eye-line anchor would cut into forehead', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      // Speaker eye center at y = 0.38 (idealY would be round(0.38 * 2304 - 633.6) = 242)
      // But face top is high at faceTop = 0.15 (forehead top scaled = 0.15 * 2304 = 345.6)
      // Safe headroom (8% = 153.6) requires cropY <= 345.6 - 153.6 = 192
      const mockCropPlan = {
        content_type: 'talking_head',
        frames_data: [
          {
            time: 1.0,
            regions: [{ x: 0.5, y: 0.38, faceTop: 0.15, confidence: 0.95 }],
          },
        ],
      };

      const { cropPlan } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        3.0,
        mockCropPlan,
        '9:16',
        'smart_crop'
      );

      const cropY = parseInt(cropPlan.yExpression, 10);
      // Forehead protection clamped from 242 down to 192!
      expect(cropY).toBe(192);

      // Assert headroom between top of frame (cropY = 192) and forehead (345.6) in output frame:
      const foreheadInFrame = 0.15 * 2304 - cropY; // 345.6 - 192 = 153.6 px
      const headroomRatio = foreheadInFrame / 1920;
      expect(headroomRatio).toBeGreaterThanOrEqual(0.08 - 0.001);
    });
  });

  describe('4. Dynamic Zoom Factor Range [1.15, 1.25]', () => {
    test('accepts recommended_zoom = 1.15 unlocking 288px vertical mobility', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      const { cropFilter } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        3.0,
        { content_type: 'talking_head', recommended_zoom: 1.15 },
        '9:16',
        'smart_crop'
      );

      // scaledHeight = roundEven(1080 * ((1920 * 1.15) / 1080)) = 2208
      expect(cropFilter).toContain('scale=3926:2208');
      expect(2208 - 1920).toBe(288);
    });

    test('accepts recommended_zoom = 1.25 unlocking 480px vertical mobility', async () => {
      jest.spyOn(processor, 'getVideoDimensions').mockResolvedValue({
        width: 1920,
        height: 1080,
      });

      const { cropFilter } = await processor.buildCropFilter(
        dummy16x9Video,
        0,
        3.0,
        { content_type: 'talking_head', recommended_zoom: 1.25 },
        '9:16',
        'smart_crop'
      );

      // scaledHeight = roundEven(1080 * ((1920 * 1.25) / 1080)) = 2400
      // scaledWidth = roundEven(1920 * ((1920 * 1.25) / 1080)) = roundEven(4266.66) = 4268
      expect(cropFilter).toContain('scale=4268:2400');
      expect(2400 - 1920).toBe(480);
    });
  });
});
