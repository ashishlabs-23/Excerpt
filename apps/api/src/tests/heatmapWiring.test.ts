import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ClipRankingEngine,
  STANDARD_PROFILE,
  type AuditableEvaluation,
} from '@excerpt/clipping-core';
import {
  DownloadIntelligenceEngine,
  readHeatmapFromInfoJson,
} from '../services/download/DownloadEngine';
import { EnvironmentInspector } from '../services/download/EnvironmentInspector';
import { YouTubeAcquisitionAdapter } from '../services/download/YouTubeAcquisitionAdapter';
import type { HeatmapSegment } from '../services/download/heatmapParser';
import { rankClipCandidates, type RankableCandidate } from '../services/pipelineUtils';
import * as urlSafety from '../services/urlSafety';

describe('M1 Heatmap End-to-End Wiring', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-heatmap-m1-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  describe('readHeatmapFromInfoJson', () => {
    it('reads <stem>.info.json next to cached input.mp4 and normalizes via parseYtDlpHeatmap', () => {
      const videoPath = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(videoPath, Buffer.alloc(16, 0x01));
      fs.writeFileSync(
        path.join(tempDir, 'input.info.json'),
        JSON.stringify({
          id: 'vid-1',
          heatmap: [
            { start_time: 10, end_time: 20, value: 100 },
            { start_time: 0, end_time: 10, value: 25 },
            { start_time: 20, end_time: 15, value: 50 }, // invalid reversed segment ignored
          ],
        }),
        'utf8'
      );

      const result = readHeatmapFromInfoJson(videoPath);
      expect(result).toEqual([
        { startSec: 0, endSec: 10, value: 0.25 },
        { startSec: 10, endSec: 20, value: 1 },
      ]);
    });

    it('reads <videoPath>.info.json when <stem>.info.json is absent', () => {
      const videoPath = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(videoPath, Buffer.alloc(16, 0x01));
      fs.writeFileSync(
        `${videoPath}.info.json`,
        JSON.stringify({
          heatmap: [
            { start_time: 5, end_time: 15, value: 40 },
            { start_time: 15, end_time: 25, value: 80 },
          ],
        }),
        'utf8'
      );

      const result = readHeatmapFromInfoJson(videoPath);
      expect(result).toEqual([
        { startSec: 5, endSec: 15, value: 0.5 },
        { startSec: 15, endSec: 25, value: 1 },
      ]);
    });

    it('returns undefined when no info.json sidecar exists', () => {
      const videoPath = path.join(tempDir, 'missing.mp4');
      expect(readHeatmapFromInfoJson(videoPath)).toBeUndefined();
    });

    it('ignores malformed JSON without throwing', () => {
      const videoPath = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(path.join(tempDir, 'input.info.json'), '{not-valid-json', 'utf8');

      expect(() => readHeatmapFromInfoJson(videoPath)).not.toThrow();
      expect(readHeatmapFromInfoJson(videoPath)).toBeUndefined();
    });
  });

  describe('DownloadIntelligenceEngine & YouTubeAcquisitionAdapter propagation', () => {
    const mockHeatmap: HeatmapSegment[] = [
      { startSec: 0, endSec: 10, value: 0.4 },
      { startSec: 10, endSec: 20, value: 1 },
    ];

    function setupEngineMocks(
      engine: DownloadIntelligenceEngine,
      outputPath: string,
      strategyHeatmap?: HeatmapSegment[]
    ) {
      jest
        .spyOn(urlSafety, 'assertSafeRemoteVideoUrl')
        .mockResolvedValue('https://www.youtube.com/watch?v=heatmap123');
      jest.spyOn(EnvironmentInspector, 'getSnapshot').mockResolvedValue({
        ytDlpVersion: '2025.01.01',
        ffmpegVersion: '7.0',
        pythonVersion: '3.12',
        nodeVersion: process.version,
        os: process.platform,
        arch: process.arch,
        cpu: 'test-cpu',
        memory: '16GB',
        timezone: 'UTC',
      } as any);
      jest.spyOn(engine, 'probeDuration').mockResolvedValue(120);
      jest.spyOn(engine, 'probeMedia').mockResolvedValue({
        width: 1920,
        height: 1080,
        vcodec: 'h264',
        acodec: 'aac',
      });
      jest.spyOn(engine as any, 'runStrategy').mockResolvedValue({
        outputPath,
        command: ['yt-dlp', 'mock'],
        finalSpeedBps: 2 * 1024 * 1024,
        ...(strategyHeatmap !== undefined ? { heatmap: strategyHeatmap } : {}),
      });
    }

    it('propagates heatmap returned by runStrategy through executeDownload', async () => {
      const outputPath = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(outputPath, Buffer.alloc(2048, 0xaa));

      const engine = new DownloadIntelligenceEngine();
      setupEngineMocks(engine, outputPath, mockHeatmap);

      const result = await engine.executeDownload(
        'https://www.youtube.com/watch?v=heatmap123',
        outputPath,
        jest.fn()
      );

      expect(result.outputPath).toBe(outputPath);
      expect(result.heatmap).toEqual(mockHeatmap);
    });

    it('falls back to .info.json sidecar when runStrategy omits heatmap', async () => {
      const outputPath = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(outputPath, Buffer.alloc(2048, 0xaa));
      fs.writeFileSync(
        path.join(tempDir, 'input.info.json'),
        JSON.stringify({
          heatmap: [
            { start_time: 0, end_time: 10, value: 50 },
            { start_time: 10, end_time: 20, value: 100 },
          ],
        }),
        'utf8'
      );

      const engine = new DownloadIntelligenceEngine();
      setupEngineMocks(engine, outputPath, undefined);

      const result = await engine.executeDownload(
        'https://www.youtube.com/watch?v=heatmap123',
        outputPath,
        jest.fn()
      );

      expect(result.heatmap).toEqual([
        { startSec: 0, endSec: 10, value: 0.5 },
        { startSec: 10, endSec: 20, value: 1 },
      ]);
    });

    it('forwards heatmap from DownloadIntelligenceEngine into AcquisitionResult', async () => {
      const outPath = path.join(tempDir, 'acquired.mp4');
      fs.writeFileSync(outPath, Buffer.alloc(4096, 0xbb));

      const mockEngine = {
        executeDownload: jest.fn().mockResolvedValue({
          outputPath: outPath,
          attempts: [{ strategyId: 'ios', result: 'success' }],
          heatmap: mockHeatmap,
        }),
      } as unknown as DownloadIntelligenceEngine;

      const adapter = new YouTubeAcquisitionAdapter(mockEngine);
      const result = await adapter.acquire(
        'https://www.youtube.com/watch?v=heatmap123',
        outPath
      );

      expect(result.outputPath).toBe(outPath);
      expect(result.heatmap).toEqual(mockHeatmap);
    });
  });

  describe('rankClipCandidates heatmapScore bonus and zero-penalty invariants', () => {
    const baseStandardCandidate = (
      id: string,
      heatmapScore?: number
    ): RankableCandidate => ({
      id,
      originalScore: 0.5,
      audioScore: 0.5,
      faceScore: 0.5,
      visualScore: 0.5,
      hookScore: 0.5,
      originalIndex: 0,
      ...(heatmapScore !== undefined ? { heatmapScore } : {}),
    });

    const baseFootballCandidate = (
      id: string,
      heatmapScore?: number
    ): RankableCandidate => ({
      id,
      originalScore: 0.5,
      audioScore: 0.5,
      faceScore: 0.5,
      visualScore: 0.5,
      hookScore: 0.5,
      originalIndex: 0,
      commentaryHype: 0.5,
      goalImportance: 0.5,
      narrativeCompleteness: 0.5,
      storyCompleteness: 0.5,
      tension: 0.5,
      matchImportance: 0.5,
      ballVisibility: 0.5,
      retentionScore: 0.5,
      ...(heatmapScore !== undefined ? { heatmapScore } : {}),
    });

    it.each([
      { label: 'standard', category: undefined, makeCandidate: baseStandardCandidate },
      { label: 'football', category: 'football', makeCandidate: baseFootballCandidate },
    ])(
      'awards capped <= 0.08 (+8.0) bonus at 1.0 and +0.04 (+4.0) at 0.5 in $label mode',
      ({ category, makeCandidate }) => {
        const baseline = rankClipCandidates(
          [makeCandidate('base')],
          undefined,
          category
        );
        const half = rankClipCandidates(
          [makeCandidate('half', 0.5)],
          undefined,
          category
        );
        const full = rankClipCandidates(
          [makeCandidate('full', 1.0)],
          undefined,
          category
        );
        const overOne = rankClipCandidates(
          [makeCandidate('over', 2.5)],
          undefined,
          category
        );

        const baseScore = baseline.scores['base'];
        expect(half.scores['half'] - baseScore).toBeCloseTo(4.0, 2);
        expect(full.scores['full'] - baseScore).toBeCloseTo(8.0, 2);
        expect(overOne.scores['over'] - baseScore).toBeCloseTo(8.0, 2);
        expect(overOne.scores['over'] - baseScore).toBeLessThanOrEqual(8.0);

        expect(baseline.scoreBreakdown.heatmap_score).toBeUndefined();
        expect(half.scoreBreakdown.heatmap_score).toBe(0.5);
        expect(full.scoreBreakdown.heatmap_score).toBe(1);
      }
    );

    it.each([undefined, 0, -1, Number.NaN])(
      'applies zero penalty (identical score) when heatmapScore is %p',
      (invalidScore) => {
        const baseline = rankClipCandidates([baseStandardCandidate('base')]);
        const tested = rankClipCandidates([
          baseStandardCandidate('tested', invalidScore),
        ]);

        expect(tested.scores['tested']).toBe(baseline.scores['base']);

        const footballBase = rankClipCandidates(
          [baseFootballCandidate('base')],
          undefined,
          'football'
        );
        const footballTested = rankClipCandidates(
          [baseFootballCandidate('tested', invalidScore)],
          undefined,
          'football'
        );
        expect(footballTested.scores['tested']).toBe(footballBase.scores['base']);
      }
    );
  });

  describe('ClipRankingEngine.rank (@excerpt/clipping-core) compatibility', () => {
    const makeEvaluation = (
      id: string,
      heatmapScore?: number
    ): AuditableEvaluation => ({
      correlationId: `corr-${id}` as any,
      candidateId: id,
      candidate: {
        candidateId: id,
        startMs: 0,
        endMs: 20000,
        durationMs: 20000,
        hook: 0.5,
        storyCompleteness: 0.5,
        speakerContext: 0.5,
        emotion: 0.5,
        visualInterest: 0.5,
        topic: 0.5,
        informationDensity: 0.5,
        platformFit: 0.5,
        novelty: 0.5,
        ...(heatmapScore !== undefined ? { heatmapScore } : {}),
        confidence: 0.9,
        evidence: ['sample transcript evidence'],
        boundaryHints: { start: '00:00', end: '00:20' },
        whySelected: ['test'],
      },
      debateTrail: { evaluations: [], compositeScore: 0.5 },
      judgeDecision: {
        finalScore: 0.5,
        confidence: 0.9,
        accept: true,
        fallbackUsed: false,
      },
      timestamp: new Date().toISOString(),
    });

    it('honors <= 0.08 heatmapScore bonus and zero penalty when absent', () => {
      const basePlan = ClipRankingEngine.rank(
        [makeEvaluation('base')],
        STANDARD_PROFILE,
        1
      );
      const halfPlan = ClipRankingEngine.rank(
        [makeEvaluation('half', 0.5)],
        STANDARD_PROFILE,
        1
      );
      const fullPlan = ClipRankingEngine.rank(
        [makeEvaluation('full', 1.0)],
        STANDARD_PROFILE,
        1
      );
      const cappedPlan = ClipRankingEngine.rank(
        [makeEvaluation('capped', 3.0)],
        STANDARD_PROFILE,
        1
      );

      const baseScore = basePlan.renderJobs[0].rankingScore;
      expect(halfPlan.renderJobs[0].rankingScore - baseScore).toBeCloseTo(0.04, 6);
      expect(fullPlan.renderJobs[0].rankingScore - baseScore).toBeCloseTo(0.08, 6);
      expect(cappedPlan.renderJobs[0].rankingScore - baseScore).toBeCloseTo(0.08, 6);

      for (const nonPositive of [0, -1, Number.NaN]) {
        const plan = ClipRankingEngine.rank(
          [makeEvaluation('np', nonPositive)],
          STANDARD_PROFILE,
          1
        );
        expect(plan.renderJobs[0].rankingScore).toBe(baseScore);
      }
    });
  });
});
