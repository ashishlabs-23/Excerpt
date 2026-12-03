import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { KinematicCropService } from '../../services/media/KinematicCropService';
import { KineticCaptionGenerator } from '../../services/kineticCaptionGenerator';
import { StorageService } from '../../services/storageService';
import { ClipRerenderService } from '../../services/render/ClipRerenderService';

describe('Pipeline Fixture Matrix — Crop, Captions, Delivery & Stage-Scoped Re-Render', () => {
  it('groups multi-face detections per timestamp and sorts chronologically for two-person conversation', () => {
    const cropService = new KinematicCropService();
    const res = cropService.computeTrajectory(
      [
        { time: 1.5, x: 900, y: 120, w: 200, h: 200, id: 'speaker_b', mar: 0.6, isSpeaking: true },
        { time: 0.0, x: 180, y: 120, w: 200, h: 200, id: 'speaker_a', mar: 0.5, isSpeaking: true },
        { time: 0.0, x: 900, y: 120, w: 200, h: 200, id: 'speaker_b', mar: 0.05, isSpeaking: false },
        { time: -1, x: 0, y: 0, w: 0, h: 100 }, // invalid zero-width detection ignored
      ],
      1920,
      1080,
      1080,
      1920
    );

    expect(res.keyframes.length).toBeGreaterThan(0);
    for (let i = 1; i < res.keyframes.length; i++) {
      expect(res.keyframes[i].timestampMs).toBeGreaterThanOrEqual(res.keyframes[i - 1].timestampMs);
    }
  });

  it('preserves explicit top caption position, sanitizes ASS control chars, and omits zero-duration events', async () => {
    const gen = new KineticCaptionGenerator();
    const outAss = path.join(os.tmpdir(), `fixture-captions-${Date.now()}.ass`);
    try {
      await gen.generateASS(
        [
          { word: 'Hello{\\pos(0,0)}\r\n', start: 0.0, end: 0.5 },
          { word: 'World', start: 0.5, end: 1.0 },
          { word: 'Clipped', start: 1.0, end: 1.0 }, // zero-duration should be filtered
        ],
        outAss,
        'submagic',
        1.0,
        {
          aspectRatio: '9:16',
          position: 'top',
          speakerFaces: [{ x: 300, y: 150, width: 300, height: 300 }],
        }
      );

      const ass = fs.readFileSync(outAss, 'utf8');
      expect(ass).toContain(',8,80,80,220,1'); // Alignment=8 (top) preserved despite speakerFaces
      expect(ass).not.toContain('{\\pos(0,0)}');
      expect(ass).not.toContain('CLIPPED');
    } finally {
      if (fs.existsSync(outAss)) fs.unlinkSync(outAss);
    }
  });

  it('verifyPlayableArtifact validates MIME and HTTP 206 byte-range support', async () => {
    const storage = StorageService.getInstance();
    const existsSpy = jest.spyOn(storage, 'checkObjectExists').mockResolvedValue(true);
    const streamSpy = jest.spyOn(storage, 'getFileStream').mockResolvedValue({
      stream: Readable.from([Buffer.from('ftypmp42')]),
      contentType: 'video/mp4',
      contentRange: 'bytes 0-1023/2048',
      statusCode: 206,
    });

    const okRes = await storage.verifyPlayableArtifact('jobs/j1/c1.mp4');
    expect(okRes.ok).toBe(true);
    expect(okRes.supportsRange).toBe(true);

    streamSpy.mockResolvedValueOnce({
      stream: Readable.from([Buffer.from('<html>')]),
      contentType: 'text/html',
      statusCode: 200,
    });
    const badMime = await storage.verifyPlayableArtifact('jobs/j1/c1.mp4');
    expect(badMime.ok).toBe(false);

    existsSpy.mockRestore();
    streamSpy.mockRestore();
  });

  it('ClipRerenderService reuses persisted PerceptionSnapshot for stage-scoped format export', async () => {
    const storage = StorageService.getInstance();
    const existsSpy = jest.spyOn(storage, 'checkObjectExists').mockResolvedValue(true);
    const streamSpy = jest.spyOn(storage, 'getFileStream').mockResolvedValue({
      stream: Readable.from([
        Buffer.from(JSON.stringify({ schemaVersion: '1.0.0', source: { durationSec: 90 } })),
      ]),
      contentType: 'application/json',
      statusCode: 200,
    });

    const service = new ClipRerenderService();
    (service as any).db = {
      getSupabase: () => ({
        from: () => ({ insert: jest.fn().mockResolvedValue({ error: null }) }),
      }),
    };

    const res = await service.enqueueRerender(
      { id: 'clip-1', job_id: 'job-1', start_time: 10, end_time: 40, metadata: {} },
      { clipId: 'clip-1', userId: 'user-1', aspectRatio: '16:9', captionPosition: 'top' }
    );

    expect(res.usedCachedPerception).toBe(true);
    expect(res.formatProfileId).toBe('1920-1080');
    expect(res.perceptionKey).toBe('jobs/job-1/perception.v1.json');

    existsSpy.mockRestore();
    streamSpy.mockRestore();
  });

  it('KineticCaptionGenerator applies LanguagePolicy font fallback and BrandPreset fontName', async () => {
    const gen = new KineticCaptionGenerator();
    const outAss = path.join(os.tmpdir(), `fixture-lang-brand-${Date.now()}.ass`);
    try {
      await gen.generateASS(
        [{ word: 'こんにちは', start: 0.0, end: 0.8 }],
        outAss,
        'submagic',
        1.0,
        { language: 'ja' }
      );
      const jaAss = fs.readFileSync(outAss, 'utf8');
      expect(jaAss).toContain('Style: Default,Noto Sans CJK JP,');

      await gen.generateASS(
        [{ word: 'Brand', start: 0.0, end: 0.8 }],
        outAss,
        'submagic',
        1.0,
        { brandPreset: { fontName: 'Inter' } }
      );
      const brandAss = fs.readFileSync(outAss, 'utf8');
      expect(brandAss).toContain('Style: Default,Inter,');
    } finally {
      if (fs.existsSync(outAss)) fs.unlinkSync(outAss);
    }
  });
});
