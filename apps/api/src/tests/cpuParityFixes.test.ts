import os from 'os';
import path from 'path';
import {
  resolvePythonScriptPath,
  isInsideAllowedBaseDir,
  getAllowedBaseDirs,
  safeSpawnPython,
} from '../lib/safeSpawnPython';
import { computeRenderCacheKey, RenderCacheKeyInput } from '../workers/renderWorker';
import { computeRenderCacheKey as sharedComputeRenderCacheKey } from '../services/render/renderCacheKey';
import { getFfmpegThreads, HARDWARE_ENCODER_CONFIGS } from '../config';

describe('CPU-First Reliability & Parity Fixes', () => {
  describe('safeSpawnPython path resolution and boundary guard', () => {
    it('resolves all 5 Python vision/crop engines under src/services/nexus/engines/', () => {
      const engines = [
        'unified_crop_planner.py',
        'broadcast_graphics_detector.py',
        'celebration_detector.py',
        'thumbnail_select.py',
        'face_focus.py',
      ];
      for (const engine of engines) {
        const resolved = resolvePythonScriptPath(engine);
        expect(resolved).not.toBeNull();
        expect(resolved!.replace(/\\/g, '/')).toContain(`src/services/nexus/engines/${engine}`);
      }
    });

    it('rejects script names with traversal or separators', () => {
      expect(resolvePythonScriptPath('')).toBeNull();
      expect(resolvePythonScriptPath('../safeSpawnPython.ts')).toBeNull();
      expect(resolvePythonScriptPath('subdir/unified_crop_planner.py')).toBeNull();
      expect(resolvePythonScriptPath('subdir\\unified_crop_planner.py')).toBeNull();
    });

    it('allows paths inside os.tmpdir() and blocks sibling prefix traversal', () => {
      const tmp = path.resolve(os.tmpdir());
      const allowed = getAllowedBaseDirs();
      expect(allowed).toContain(tmp);

      expect(isInsideAllowedBaseDir(path.join(tmp, 'excerpt-job-123', 'frames'))).toBe(true);
      expect(isInsideAllowedBaseDir(tmp)).toBe(true);

      // Prefix-collision attack: e.g. /tmp_evil or C:\...\Temp_evil must NOT match
      const siblingEvil = `${tmp}_evil${path.sep}secret.mp4`;
      expect(isInsideAllowedBaseDir(siblingEvil, [tmp])).toBe(false);

      // Traversal outside allowed root must fail
      const escaped = path.resolve(tmp, '..', '..', 'etc', 'passwd');
      expect(isInsideAllowedBaseDir(escaped, [tmp])).toBe(false);
    });

    it('safeSpawnPython rejects shell metacharacters and out-of-root paths before spawning', async () => {
      await expect(
        safeSpawnPython('unified_crop_planner.py', ['--frames', 'foo;rm -rf /'])
      ).rejects.toThrow(/Disallowed shell metacharacter/);

      const outsidePath = path.resolve(os.tmpdir(), '..', 'nonexistent_outside_root', 'video.mp4');
      await expect(
        safeSpawnPython('unified_crop_planner.py', ['--frames', outsidePath])
      ).rejects.toThrow(/Path argument traversal attempt/);
    });
  });

  describe('renderWorker L5 computeRenderCacheKey', () => {
    const baseInput: RenderCacheKeyInput = {
      urlToHash: 'https://example.com/video.mp4',
      clipStart: 10,
      clipEnd: 40,
      cropPlan: { mode: 'dynamic', points: [{ t: 0, x: 0.5 }] },
      aspectRatio: '9:16',
      framingMode: 'dynamic',
      captionStyle: 'submagic',
      captionWords: [{ word: 'hello', start: 10.1, end: 10.4 }],
      generationMode: 'quality',
      hookText: 'Watch this!',
    };

    it('is deterministic for identical inputs and re-exported identically from renderWorker', () => {
      expect(computeRenderCacheKey).toBe(sharedComputeRenderCacheKey);
      expect(computeRenderCacheKey(baseInput)).toBe(computeRenderCacheKey({ ...baseInput }));
    });

    it('changes hash when aspectRatio changes', () => {
      expect(computeRenderCacheKey({ ...baseInput, aspectRatio: '16:9' })).not.toBe(
        computeRenderCacheKey(baseInput)
      );
    });

    it('changes hash when framingMode changes', () => {
      expect(computeRenderCacheKey({ ...baseInput, framingMode: 'fit_blur' })).not.toBe(
        computeRenderCacheKey(baseInput)
      );
    });

    it('changes hash when captionStyle or captionWords change', () => {
      expect(computeRenderCacheKey({ ...baseInput, captionStyle: 'minimal' })).not.toBe(
        computeRenderCacheKey(baseInput)
      );
      expect(
        computeRenderCacheKey({
          ...baseInput,
          captionWords: [{ word: 'changed', start: 10.1, end: 10.4 }],
        })
      ).not.toBe(computeRenderCacheKey(baseInput));
    });

    it('changes hash when generationMode changes', () => {
      expect(computeRenderCacheKey({ ...baseInput, generationMode: 'draft' })).not.toBe(
        computeRenderCacheKey(baseInput)
      );
    });

    it('changes hash when hookText changes', () => {
      expect(computeRenderCacheKey({ ...baseInput, hookText: 'Different hook' })).not.toBe(
        computeRenderCacheKey(baseInput)
      );
    });
  });

  describe('config EXCERPT_FFMPEG_THREADS', () => {
    const originalThreads = process.env.EXCERPT_FFMPEG_THREADS;

    afterEach(() => {
      if (originalThreads === undefined) {
        delete process.env.EXCERPT_FFMPEG_THREADS;
      } else {
        process.env.EXCERPT_FFMPEG_THREADS = originalThreads;
      }
    });

    it('defaults to "0" (all cores / auto) when unset or invalid', () => {
      delete process.env.EXCERPT_FFMPEG_THREADS;
      expect(getFfmpegThreads()).toBe('0');

      const args = HARDWARE_ENCODER_CONFIGS.libx264.getArgs(false);
      const threadsIdx = args.indexOf('-threads');
      expect(threadsIdx).toBeGreaterThan(-1);
      expect(args[threadsIdx + 1]).toBe('0');

      process.env.EXCERPT_FFMPEG_THREADS = 'invalid';
      expect(getFfmpegThreads()).toBe('0');

      for (const bad of ['', '   ', '-2', '2.5']) {
        process.env.EXCERPT_FFMPEG_THREADS = bad;
        expect(getFfmpegThreads()).toBe('0');
      }
    });

    it('honors explicit positive integer EXCERPT_FFMPEG_THREADS', () => {
      process.env.EXCERPT_FFMPEG_THREADS = '2';
      expect(getFfmpegThreads()).toBe('2');

      const args = HARDWARE_ENCODER_CONFIGS.libx264.getArgs(false);
      const threadsIdx = args.indexOf('-threads');
      expect(args[threadsIdx + 1]).toBe('2');
    });
  });
});
