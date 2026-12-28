import express, { Router } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import ts from 'typescript';
import {
  escapeXml,
  formatFcpxmlTime,
  formatFcpxmlDuration,
  computeFcpxmlHandles,
  buildFcpxml19,
} from '../services/fcpxmlExport';

const mockGetClip = jest.fn();
const mockCreateSignedUrl = jest.fn();

jest.mock('../services/queueService', () => ({ queueService: {} }));
jest.mock('../services/supabaseService', () => ({
  DatabaseService: jest.fn().mockImplementation(() => ({})),
  supabase: {},
}));
jest.mock('../services/firebaseService', () => ({
  firebaseDb: {},
  initFirebaseAdmin: jest.fn(),
  getFirebaseAuthAdmin: jest.fn(),
}));
jest.mock('../services/repositories/ClipRepository', () => ({
  clipRepository: { getClip: (...args: any[]) => mockGetClip(...args) },
}));
jest.mock('../services/repositories/JobRepository', () => ({ jobRepository: {} }));
jest.mock('../services/videoProcessor', () => ({
  VideoProcessor: jest.fn().mockImplementation(() => ({})),
}));
jest.mock('../services/captionService', () => ({
  CaptionService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock('../services/storageService', () => ({
  StorageService: {
    getInstance: () => ({
      createSignedUrl: (...args: any[]) => mockCreateSignedUrl(...args),
    }),
  },
}));
jest.mock('../services/urlSafety', () => ({
  assertSafeRemoteVideoUrl: jest.fn(),
  fetchSecurely: jest.fn(),
}));
jest.mock('../middleware/security', () => ({
  jobSubmissionRateLimit: (_req: any, _res: any, next: any) => next(),
  metadataLookupRateLimit: (_req: any, _res: any, next: any) => next(),
  requireJobSubmissionAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../middleware/firebaseAuth', () => ({
  requireUserJWT: (req: any, _res: any, next: any) => {
    const testUser = req.headers['x-test-user'];
    req.user = { id: typeof testUser === 'string' ? testUser : 'owner-1' };
    next();
  },
}));
jest.mock('../middleware/adminAuth', () => ({
  adminAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../middleware/concurrentJobCap', () => ({
  concurrentJobCap: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../middleware/validateVideoUrl', () => ({
  validateVideoUrlMiddleware: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../validation/fileValidation', () => ({
  verifyUploadedMedia: jest.fn(),
}));
jest.mock('../services/intelligence/SocialMetadataGenerator', () => ({
  SocialMetadataGenerator: { generateBundle: jest.fn() },
}));

function loadVideoRouter(): Router {
  const videoRoutePath = path.resolve(__dirname, '../routes/video.ts');
  const routesDir = path.dirname(videoRoutePath);
  const source = fs.readFileSync(videoRoutePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod: { exports: any } = { exports: {} };
  const localRequire = (id: string) => {
    if (id.startsWith('.')) {
      return require(path.resolve(routesDir, id));
    }
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', outputText);
  fn(mod.exports, localRequire, mod, videoRoutePath, routesDir);
  return mod.exports.default;
}

const videoRouter = loadVideoRouter();

describe('R2 — FCPXML 1.9 Export & Route Contract', () => {
  describe('escapeXml', () => {
    it('escapes XML special characters and strips invalid XML 1.0 control characters', () => {
      const raw = 'Clip <1> & "2" \'3\'\x00\x07\x0B\x1F\x7F\n\tOK';
      const escaped = escapeXml(raw);
      expect(escaped).toBe('Clip &lt;1&gt; &amp; &quot;2&quot; &apos;3&apos;\n\tOK');
      expect(escaped).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/);
    });

    it('handles null, undefined, and numeric values safely', () => {
      expect(escapeXml(null)).toBe('');
      expect(escapeXml(undefined)).toBe('');
      expect(escapeXml(42)).toBe('42');
    });

    it('strips XML 1.0 non-characters (U+FFFE, U+FFFF) and unpaired surrogates while preserving valid emoji/Unicode', () => {
      const truncatedEmoji = ('a'.repeat(56) + '🔥').substring(0, 57) + '...';
      const raw = `🎬नमस्ते مرحبا\uFFFE\uFFFF ${truncatedEmoji}`;
      const escaped = escapeXml(raw);

      expect(escaped).toContain('🎬नमस्ते مرحبا');
      expect(escaped).not.toMatch(/[\uFFFE\uFFFF]/);
      expect(escaped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });
  });

  describe('formatFcpxmlTime & formatFcpxmlDuration', () => {
    it('formats rational 30fps FCPXML time strings accurately', () => {
      expect(formatFcpxmlTime(0)).toBe('0s');
      expect(formatFcpxmlTime(-5)).toBe('0s');
      expect(formatFcpxmlTime(Number.NaN)).toBe('0s');
      expect(formatFcpxmlTime(1 / 30)).toBe('100/3000s');
      expect(formatFcpxmlTime(1)).toBe('3000/3000s');
      expect(formatFcpxmlTime(45.5)).toBe('136500/3000s');
    });

    it('clamps sub-frame positive durations up to 100/3000s so assets/clips never emit 0s duration', () => {
      expect(formatFcpxmlDuration(0)).toBe('0s');
      expect(formatFcpxmlDuration(-1)).toBe('0s');
      expect(formatFcpxmlDuration(0.005)).toBe('100/3000s');
      expect(formatFcpxmlDuration(1 / 60 - 0.0001)).toBe('100/3000s');
      expect(formatFcpxmlDuration(10)).toBe('30000/3000s');
    });
  });

  describe('computeFcpxmlHandles', () => {
    it('computes ±30s handles when clip sits inside source bounds', () => {
      const handles = computeFcpxmlHandles(45, 75, 200);
      expect(handles).toEqual({
        clipStartSec: 45,
        clipEndSec: 75,
        clipDurationSec: 30,
        handleStartSec: 15,
        handleEndSec: 105,
        handleDurationSec: 90,
      });
    });

    it('clamps handleStartSec at 0 when start < 30s and handleEndSec at sourceDurationSec', () => {
      const handles = computeFcpxmlHandles(10, 95, 100);
      expect(handles).toEqual({
        clipStartSec: 10,
        clipEndSec: 95,
        clipDurationSec: 85,
        handleStartSec: 0,
        handleEndSec: 100,
        handleDurationSec: 100,
      });
    });

    it('clamps clipEndSec to sourceDurationSec when endSec exceeds source duration', () => {
      const handles = computeFcpxmlHandles(50, 140, 120);
      expect(handles).toEqual({
        clipStartSec: 50,
        clipEndSec: 120,
        clipDurationSec: 70,
        handleStartSec: 20,
        handleEndSec: 120,
        handleDurationSec: 100,
      });
    });

    it('allows omitted sourceDurationSec without upper clamp', () => {
      const handles = computeFcpxmlHandles(5, 35, null);
      expect(handles).toEqual({
        clipStartSec: 5,
        clipEndSec: 35,
        clipDurationSec: 30,
        handleStartSec: 0,
        handleEndSec: 65,
        handleDurationSec: 65,
      });
    });

    it('throws on invalid, non-finite, or inverted time ranges', () => {
      expect(() => computeFcpxmlHandles(30, 30)).toThrow('Invalid clip time range');
      expect(() => computeFcpxmlHandles(40, 20)).toThrow('Invalid clip time range');
      expect(() => computeFcpxmlHandles(-10, 0)).toThrow('Invalid clip time range');
      expect(() => computeFcpxmlHandles(Number.NaN, 10)).toThrow('Invalid clip time range');
      expect(() => computeFcpxmlHandles(10, Number.POSITIVE_INFINITY)).toThrow('Invalid clip time range');
      expect(() => computeFcpxmlHandles(50, 80, 40)).toThrow('Invalid clip time range');
    });
  });

  describe('buildFcpxml19', () => {
    it('emits valid FCPXML 1.9 structure with Case A source media handles', () => {
      const { xml, filename, handles } = buildFcpxml19({
        clipId: 'clip_case_a',
        title: 'Big Reveal & "Hook" <1>',
        src: 'https://cdn.example.com/source.mp4?token=a&b=1',
        isSourceMedia: true,
        startSec: 45,
        endSec: 75,
        sourceDurationSec: 180,
        aspectRatio: '9:16',
      });

      expect(filename).toBe('clip-clip_case_a.fcpxml');
      expect(handles.handleStartSec).toBe(15);
      expect(handles.handleDurationSec).toBe(90);

      expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(xml).toContain('<!DOCTYPE fcpxml>');
      expect(xml).toContain('<fcpxml version="1.9">');
      expect(xml).toContain('<format id="r1" name="FFVideoFormat1080p30" frameDuration="100/3000s" width="1080" height="1920"/>');
      expect(xml).toContain('name="Big Reveal &amp; &quot;Hook&quot; &lt;1&gt;"');
      expect(xml).toContain('src="https://cdn.example.com/source.mp4?token=a&amp;b=1"');
      expect(xml).toContain('hasVideo="1" hasAudio="1" format="r1"');
      // Asset spans [15s, 105s] (duration 90s); asset-clip starts at 45s for 30s
      expect(xml).toContain('<asset id="r2" name="Big Reveal &amp; &quot;Hook&quot; &lt;1&gt;" src="https://cdn.example.com/source.mp4?token=a&amp;b=1" start="45000/3000s" duration="270000/3000s" hasVideo="1" hasAudio="1" format="r1"/>');
      expect(xml).toContain('<sequence format="r1" duration="90000/3000s" tcStart="0s" tcFormat="NDF">');
      expect(xml).toContain('<asset-clip name="Big Reveal &amp; &quot;Hook&quot; &lt;1&gt;" ref="r2" offset="0s" start="135000/3000s" duration="90000/3000s" format="r1"/>');
      expect(xml).toContain('</fcpxml>');
    });

    it('aligns asset and asset-clip at 0s in Case B rendered URL fallback', () => {
      const { xml, handles } = buildFcpxml19({
        clipId: 'clip_case_b',
        title: 'Rendered Clip',
        src: 'https://cdn.example.com/rendered/clip.mp4',
        isSourceMedia: false,
        startSec: 45,
        endSec: 75,
        sourceDurationSec: 180,
      });

      expect(handles.handleDurationSec).toBe(90);
      expect(xml).toContain('src="https://cdn.example.com/rendered/clip.mp4" start="0s" duration="90000/3000s" hasVideo="1" hasAudio="1" format="r1"/>');
      expect(xml).toContain('<asset-clip name="Rendered Clip" ref="r2" offset="0s" start="0s" duration="90000/3000s" format="r1"/>');
    });

    it('never leaks raw local disk paths or unsigned storage keys and falls back to relative placeholder', () => {
      for (const unsafeSrc of [
        'G:\\My Drive\\Projects\\Excerpt\\temp\\clip.mp4',
        '/tmp/excerpt/clip.mp4',
        'jobs/job-1/clip-1.mp4',
        '',
        undefined,
      ]) {
        const { xml } = buildFcpxml19({
          clipId: 'safe-clip-1',
          src: unsafeSrc,
          isSourceMedia: true,
          startSec: 10,
          endSec: 25,
        });
        expect(xml).toContain('src="clip-safe-clip-1.mp4"');
        expect(xml).toContain('start="0s" duration="45000/3000s"');
        expect(xml).not.toContain('G:\\');
        expect(xml).not.toContain('/tmp/');
        expect(xml).not.toContain('jobs/job-1');
        expect(xml).not.toContain('src=""');
      }
    });

    it.each([
      ['16:9', 1920, 1080],
      ['1920-1080', 1920, 1080],
      ['1920x1080', 1920, 1080],
      ['9:16', 1080, 1920],
      ['1080-1920', 1080, 1920],
      [undefined, 1080, 1920],
    ])('maps aspectRatio %s to %dx%d format dimensions', (aspectRatio, expectedW, expectedH) => {
      const { xml } = buildFcpxml19({
        clipId: 'dim-test',
        startSec: 0,
        endSec: 10,
        aspectRatio,
      });
      expect(xml).toContain(`width="${expectedW}" height="${expectedH}"`);
    });

    it('sanitizes clipId and caps safeId at 64 characters for filename', () => {
      const longUnsafeId = '../very/long/clip:id?with*bad#chars_' + 'a'.repeat(80);
      const { filename } = buildFcpxml19({
        clipId: longUnsafeId,
        startSec: 0,
        endSec: 10,
      });
      expect(filename.startsWith('clip-')).toBe(true);
      expect(filename.endsWith('.fcpxml')).toBe(true);
      const safeId = filename.slice('clip-'.length, -'.fcpxml'.length);
      expect(safeId.length).toBe(64);
      expect(safeId).toMatch(/^[a-zA-Z0-9_-]+$/);
    });
  });

  describe('GET /api/video/clips/:clipId/xml route contract', () => {
    let server: http.Server;
    let baseUrl: string;
    const origNodeEnv = process.env.NODE_ENV;

    beforeAll(async () => {
      const app = express();
      app.use('/api/video', videoRouter);
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number };
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      process.env.NODE_ENV = origNodeEnv;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    });

    beforeEach(() => {
      jest.clearAllMocks();
      process.env.NODE_ENV = origNodeEnv;
    });

    it('returns 404 when clip does not exist', async () => {
      mockGetClip.mockResolvedValueOnce(null);
      const res = await fetch(`${baseUrl}/api/video/clips/missing-id/xml`);
      expect(res.status).toBe(404);
      const body: any = await res.json();
      expect(body.error).toBe('Clip not found');
    });

    it('returns 403 in production when non-owner requests clip', async () => {
      process.env.NODE_ENV = 'production';
      mockGetClip.mockResolvedValueOnce({
        id: 'clip-owned',
        user_id: 'owner-1',
        start_time: 10,
        end_time: 40,
      });
      const res = await fetch(`${baseUrl}/api/video/clips/clip-owned/xml`, {
        headers: { 'x-test-user': 'attacker-2' },
      });
      expect(res.status).toBe(403);
    });

    it('returns 400 when clip time range is invalid', async () => {
      mockGetClip.mockResolvedValueOnce({
        id: 'clip-bad-range',
        user_id: 'owner-1',
        start_time: 50,
        end_time: 20,
      });
      const res = await fetch(`${baseUrl}/api/video/clips/clip-bad-range/xml`);
      expect(res.status).toBe(400);
      const body: any = await res.json();
      expect(body.error).toBe('Invalid clip time range');
    });

    it('supports Firestore startMs/endMs schema and returns FCPXML headers & Case A source URL', async () => {
      mockGetClip.mockResolvedValueOnce({
        id: 'clip_ms_1',
        userId: 'owner-1',
        startMs: 40000,
        endMs: 70000,
        title: 'Firestore & Clip',
        metadata: {
          aspectRatio: '16:9',
          source_duration_sec: 120,
          source_artifact: {
            source_video_url: 'https://b2.example.com/source.mp4',
          },
        },
      });

      const res = await fetch(`${baseUrl}/api/video/clips/clip_ms_1/xml`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/xml');
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="clip-clip_ms_1.fcpxml"');

      const xml = await res.text();
      expect(xml).toContain('<fcpxml version="1.9">');
      expect(xml).toContain('width="1920" height="1080"');
      expect(xml).toContain('src="https://b2.example.com/source.mp4"');
      // start=40s => handleStart=10s (30000/3000s), end=70s => handleEnd=100s => handleDuration=90s (270000/3000s)
      expect(xml).toContain('start="30000/3000s" duration="270000/3000s"');
      expect(xml).toContain('<asset-clip name="Firestore &amp; Clip" ref="r2" offset="0s" start="120000/3000s" duration="90000/3000s" format="r1"/>');
    });

    it('falls back safely when clip only has local disk path and uses Case B signed URL when available', async () => {
      mockGetClip.mockResolvedValueOnce({
        id: 'clip_local_only',
        user_id: 'owner-1',
        start_time: 10,
        end_time: 35,
        video_url: 'G:\\My Drive\\temp\\clip_local_only.mp4',
      });
      mockCreateSignedUrl.mockResolvedValueOnce('G:\\My Drive\\temp\\clip_local_only.mp4');

      const res = await fetch(`${baseUrl}/api/video/clips/clip_local_only/xml`);
      expect(res.status).toBe(200);
      const xml = await res.text();
      expect(xml).toContain('src="clip-clip_local_only.mp4"');
      expect(xml).not.toContain('G:\\');
      expect(xml).toContain('start="0s" duration="75000/3000s"');
    });

    it('strips XML 1.0 forbidden non-characters (U+FFFE, U+FFFF) from clip titles', async () => {
      mockGetClip.mockResolvedValueOnce({
        id: 'clip_nonchar',
        user_id: 'owner-1',
        title: 'Title\uFFFE\uFFFFEnd',
        start_time: 10,
        end_time: 20,
      });

      const res = await fetch(`${baseUrl}/api/video/clips/clip_nonchar/xml`);
      expect(res.status).toBe(200);
      const xml = await res.text();
      expect(xml).not.toContain('\uFFFE');
      expect(xml).not.toContain('\uFFFF');
      expect(xml).toContain('name="TitleEnd"');
    });
  });
});
