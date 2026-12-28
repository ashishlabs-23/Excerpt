import fs from 'fs';
import os from 'os';
import path from 'path';

const mockRenderSinglePassClip = jest.fn();
const mockGenerateThumbnail = jest.fn();
const mockGetRenderCache = jest.fn();
const mockSetRenderCache = jest.fn();
const mockUpdateRenderJob = jest.fn();
const mockUpdateClipStatus = jest.fn();
const mockSaveRenderMetrics = jest.fn();
const mockCheckAndFinalizeRenderFanIn = jest.fn();
const mockLogProductionFailure = jest.fn();
const mockUploadFile = jest.fn();
const mockVerifyPlayableArtifact = jest.fn();
const mockCheckObjectExists = jest.fn();

jest.mock('../services/videoProcessor', () => {
  const actual = jest.requireActual('../services/videoProcessor');
  return {
    ...actual,
    VideoProcessor: jest.fn().mockImplementation(() => ({
      renderSinglePassClip: (...args: any[]) => mockRenderSinglePassClip(...args),
      generateThumbnail: (...args: any[]) => mockGenerateThumbnail(...args),
      getVideoDimensions: jest.fn().mockResolvedValue({ width: 1920, height: 1080 }),
    })),
    getBinaryPath: jest.fn().mockReturnValue('ffprobe'),
  };
});

jest.mock('../services/supabaseService', () => ({
  DatabaseService: jest.fn().mockImplementation(() => ({
    getRenderCache: (...args: any[]) => mockGetRenderCache(...args),
    setRenderCache: (...args: any[]) => mockSetRenderCache(...args),
    updateRenderJob: (...args: any[]) => mockUpdateRenderJob(...args),
    updateClipStatus: (...args: any[]) => mockUpdateClipStatus(...args),
    saveRenderMetrics: (...args: any[]) => mockSaveRenderMetrics(...args),
    checkAndFinalizeRenderFanIn: (...args: any[]) => mockCheckAndFinalizeRenderFanIn(...args),
    logProductionFailure: (...args: any[]) => mockLogProductionFailure(...args),
    getSupabase: jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            single: jest.fn().mockResolvedValue({ data: { metadata: {} } }),
            in: jest.fn().mockResolvedValue({ data: [], error: null }),
          }),
        }),
        update: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            select: jest.fn().mockResolvedValue({ data: [{ id: 'clip-1' }], error: null }),
          }),
        }),
        upsert: jest.fn().mockResolvedValue({ error: null }),
        insert: jest.fn().mockResolvedValue({ error: null }),
      }),
    }),
  })),
}));

jest.mock('../services/storageService', () => ({
  StorageService: {
    getInstance: () => ({
      uploadFile: (...args: any[]) => mockUploadFile(...args),
      verifyPlayableArtifact: (...args: any[]) => mockVerifyPlayableArtifact(...args),
      checkObjectExists: (...args: any[]) => mockCheckObjectExists(...args),
    }),
  },
}));

jest.mock('../services/captionService', () => ({
  CaptionService: jest.fn().mockImplementation(() => ({
    generateASS: jest.fn(),
  })),
}));

jest.mock('../services/download/ensureSourceVideo', () => ({
  ensureSourceVideo: jest.fn().mockResolvedValue({
    videoPath: path.join(os.tmpdir(), 'dummy-source.mp4'),
    telemetry: { strategy: 'mock' },
  }),
}));

jest.mock('../services/StorageCapacityManager', () => ({
  StorageCapacityManager: {
    estimateRenderBytes: jest.fn().mockReturnValue(1024 * 1024),
  },
  storageCapacityManager: {
    requestReservation: jest.fn().mockResolvedValue({ canProceed: true, reservationId: 'res-1' }),
    settleReservation: jest.fn().mockResolvedValue({ success: true }),
    releaseReservation: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../services/firebaseService', () => ({
  firebaseDb: {
    readQueue: jest.fn().mockReturnValue({ clips: {} }),
    writeQueue: jest.fn(),
    getRenderJobsForJob: jest.fn().mockReturnValue([]),
  },
}));

jest.mock('../services/render/JobFinalizerService', () => ({
  JobFinalizerService: {
    finalizeJob: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../services/logger', () => ({
  installConsoleLogger: jest.fn(),
  withLogContext: (_ctx: any, fn: () => Promise<any>) => fn(),
}));

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return {
    ...actual,
    execFile: jest.fn((_bin: string, _args: string[], cb: (err: any, result: { stdout: string; stderr: string }) => void) => {
      cb(null, {
        stdout: JSON.stringify({
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, pix_fmt: 'yuv420p' },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
          format: { duration: '15.000' },
        }),
        stderr: '',
      });
    }),
  };
});

import { buildSinglePassAudioFilterParts } from '../services/videoProcessor';
import { processRenderJob } from '../workers/renderWorker';

describe('R1 — Opt-In Voice Denoise (afftdn) & RenderWorker Integration', () => {
  describe('buildSinglePassAudioFilterParts', () => {
    it('omits afftdn by default when enableVoiceDenoise is undefined or false', () => {
      const defaultParts = buildSinglePassAudioFilterParts({ effectiveDuration: 20 });
      const explicitFalseParts = buildSinglePassAudioFilterParts({
        enableVoiceDenoise: false,
        effectiveDuration: 20,
      });

      for (const parts of [defaultParts, explicitFalseParts]) {
        expect(parts).toEqual([
          'asetpts=PTS-STARTPTS',
          'aresample=async=1',
          'highpass=f=80',
          'afade=t=in:st=0:d=0.035:curve=hsin',
          'afade=t=out:st=19.965:d=0.035:curve=hsin',
          'loudnorm=I=-16:TP=-1.5:LRA=11:linear=false',
        ]);
        expect(parts.join(',')).not.toContain('afftdn');
      }
    });

    it('inserts afftdn=nr=12:nf=-40:tn=1 right after highpass=f=80 and before afade/loudnorm when enabled', () => {
      const parts = buildSinglePassAudioFilterParts({
        enableVoiceDenoise: true,
        effectiveDuration: 20,
      });

      expect(parts).toEqual([
        'asetpts=PTS-STARTPTS',
        'aresample=async=1',
        'highpass=f=80',
        'afftdn=nr=12:nf=-40:tn=1',
        'afade=t=in:st=0:d=0.035:curve=hsin',
        'afade=t=out:st=19.965:d=0.035:curve=hsin',
        'loudnorm=I=-16:TP=-1.5:LRA=11:linear=false',
      ]);

      const hpIdx = parts.indexOf('highpass=f=80');
      const afftdnIdx = parts.indexOf('afftdn=nr=12:nf=-40:tn=1');
      const fadeInIdx = parts.findIndex((p) => p.startsWith('afade=t=in'));
      const loudnormIdx = parts.indexOf('loudnorm=I=-16:TP=-1.5:LRA=11:linear=false');

      expect(afftdnIdx).toBe(hpIdx + 1);
      expect(afftdnIdx).toBeLessThan(fadeInIdx);
      expect(fadeInIdx).toBeLessThan(loudnormIdx);
    });

    it('places afftdn after highpass=f=80 and immediately before aselect when selectCond is provided', () => {
      const parts = buildSinglePassAudioFilterParts({
        enableVoiceDenoise: true,
        selectCond: 'between(t,0,5)+between(t,7,15)',
        effectiveDuration: 13,
      });

      expect(parts).toEqual([
        'asetpts=PTS-STARTPTS',
        'aresample=async=1',
        'highpass=f=80',
        'afftdn=nr=12:nf=-40:tn=1',
        "aselect='between(t,0,5)+between(t,7,15)',asetpts=N/SR/TB",
        'afade=t=in:st=0:d=0.035:curve=hsin',
        'afade=t=out:st=12.965:d=0.035:curve=hsin',
        'loudnorm=I=-16:TP=-1.5:LRA=11:linear=false',
      ]);
    });
  });

  describe('renderWorker.processRenderJob voice denoise forwarding & L5 render_cache bypass', () => {
    const ftypHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // 'ftyp'
      0x69, 0x73, 0x6f, 0x6d, // 'isom'
      0x00, 0x00, 0x02, 0x00,
    ]);
    let tempWorkDir: string;
    let origCwd: string;
    let origBypassCache: string | undefined;

    beforeEach(() => {
      jest.clearAllMocks();
      origCwd = process.cwd();
      origBypassCache = process.env.BYPASS_RENDER_CACHE;
      delete process.env.BYPASS_RENDER_CACHE;
      tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-denoise-test-'));
      process.chdir(tempWorkDir);

      mockRenderSinglePassClip.mockImplementation(async (opts: any) => {
        fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
        fs.writeFileSync(opts.outputPath, ftypHeader);
      });
      mockGenerateThumbnail.mockImplementation(async (_inPath: string, thumbPath: string) => {
        fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
        fs.writeFileSync(thumbPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      });
      mockGetRenderCache.mockResolvedValue(null);
      mockSetRenderCache.mockResolvedValue(undefined);
      mockUpdateRenderJob.mockResolvedValue(undefined);
      mockUpdateClipStatus.mockResolvedValue(undefined);
      mockSaveRenderMetrics.mockResolvedValue(undefined);
      mockCheckAndFinalizeRenderFanIn.mockResolvedValue({ claimed: false });
      mockLogProductionFailure.mockResolvedValue(undefined);
      mockUploadFile.mockResolvedValue('https://cdn.example.com/clip.mp4');
      mockVerifyPlayableArtifact.mockResolvedValue({
        ok: true,
        contentType: 'video/mp4',
        supportsRange: true,
      });
      mockCheckObjectExists.mockResolvedValue(true);
    });

    afterEach(() => {
      process.chdir(origCwd);
      if (origBypassCache === undefined) {
        delete process.env.BYPASS_RENDER_CACHE;
      } else {
        process.env.BYPASS_RENDER_CACHE = origBypassCache;
      }
      fs.rmSync(tempWorkDir, { recursive: true, force: true });
    });

    it('forwards enableVoiceDenoise: true and bypasses both L5 getRenderCache and setRenderCache', async () => {
      await processRenderJob({
        id: 'rj-denoise-on',
        job_id: 'job-denoise-on',
        clip_id: 'clip-denoise-on',
        attempt_count: 1,
        payload: {
          videoUrl: 'https://example.com/video.mp4',
          clipStart: 0,
          clipEnd: 15,
          clipWords: [],
          captionPolicy: { required: false, style: 'submagic', allowUncaptionedFallback: true },
          aspectRatio: '9:16',
          enableVoiceDenoise: true,
        },
      });

      expect(mockRenderSinglePassClip).toHaveBeenCalledTimes(1);
      expect(mockRenderSinglePassClip.mock.calls[0][0].enableVoiceDenoise).toBe(true);
      expect(mockGetRenderCache).not.toHaveBeenCalled();
      expect(mockSetRenderCache).not.toHaveBeenCalled();
    });

    it('forwards enableVoiceDenoise: false and uses L5 render_cache when enableVoiceDenoise is omitted', async () => {
      await processRenderJob({
        id: 'rj-denoise-off',
        job_id: 'job-denoise-off',
        clip_id: 'clip-denoise-off',
        attempt_count: 1,
        payload: {
          videoUrl: 'https://example.com/video.mp4',
          clipStart: 0,
          clipEnd: 15,
          clipWords: [],
          captionPolicy: { required: false, style: 'submagic', allowUncaptionedFallback: true },
          aspectRatio: '9:16',
        },
      });

      expect(mockRenderSinglePassClip).toHaveBeenCalledTimes(1);
      expect(mockRenderSinglePassClip.mock.calls[0][0].enableVoiceDenoise).toBe(false);
      expect(mockGetRenderCache).toHaveBeenCalledTimes(1);
      expect(mockSetRenderCache).toHaveBeenCalledTimes(1);
    });
  });
});
