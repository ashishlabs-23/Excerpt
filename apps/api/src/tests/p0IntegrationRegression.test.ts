import { CandidateStage } from '../workers/stages/CandidateStage';
import { resolveCaptionLayout } from '../services/kineticCaptionGenerator';
import { parseYtDlpHeatmap, extractCandidateHeatmapScore } from '../services/download/heatmapParser';

describe('P0 Research Integration Regression Suite', () => {
  it('parses yt-dlp heatmap safely and extracts peak overlap score per clip', () => {
    const parsed = parseYtDlpHeatmap([
      { start_time: 0, end_time: 10, value: 25 },
      { start_time: 10, end_time: 20, value: 100 },
      { start_time: 20, end_time: 15, value: 999 }, // invalid reversed range
      { start_time: 30, end_time: 40, value: -5 },  // negative value
      null,
    ]);

    expect(parsed).toEqual([
      { startSec: 0, endSec: 10, value: 0.25 },
      { startSec: 10, endSec: 20, value: 1 },
    ]);
    expect(extractCandidateHeatmapScore(parsed, 12, 18)).toBe(1);
    expect(extractCandidateHeatmapScore(parsed, 50, 70)).toBeUndefined();
    expect(parseYtDlpHeatmap(undefined)).toEqual([]);
  });

  it('places split_stack vertical captions directly on the horizontal seam', () => {
    const layout = resolveCaptionLayout({ framingMode: 'split_stack' }, 1080, 1920, false);
    expect(layout.alignment).toBe(5);
    expect(layout.marginV).toBe(0);

    // Landscape clips keep standard bottom placement
    const landscape = resolveCaptionLayout({ framingMode: 'split_stack' }, 1920, 1080, true);
    expect(landscape.alignment).toBe(2);
    expect(landscape.marginV).toBe(90);
  });

  it('wires 1s signal timeline into detectClips and invokes head-to-head rerank on >= 3 finalists', async () => {
    const stage = new CandidateStage();
    const detected = [
      { id: 'c0', start_time: 0, end_time: 20, title: 'Clip A', virality_score: 82 },
      { id: 'c1', start_time: 25, end_time: 45, title: 'Clip B', virality_score: 81 },
      { id: 'c2', start_time: 50, end_time: 70, title: 'Clip C', virality_score: 80 },
    ];

    const detectClips = jest.fn().mockResolvedValue(detected);
    const rerankFinalistsHeadToHead = jest.fn().mockResolvedValue([detected[2], detected[0], detected[1]]);

    const mockAiService: any = { detectClips, rerankFinalistsHeadToHead };
    const ctx: any = {};

    const result = await stage.execute({
      jobId: 'job-p0',
      videoUrl: 'https://example.com/v.mp4',
      numClips: 3,
      sourceDuration: 90,
      transcriptionText: '0.0s: sample speech with a huge reveal right at twelve seconds',
      segments: [],
      intent: 'viral',
      audioEnergy: [
        { second: 11, energy: 0.05 },
        { second: 12, energy: 0.95 },
      ],
      sceneCutsSec: [12.2],
      heatmap: [{ startSec: 10, endSec: 20, value: 0.9 }],
      aiService: mockAiService,
      pipelineContext: ctx,
    });

    expect(result.success).toBe(true);
    const passedSummary = detectClips.mock.calls[0][7];
    expect(typeof passedSummary).toBe('string');
    expect(passedSummary).toContain('MULTIMODAL SIGNAL PEAKS');
    expect(passedSummary).toContain('silence_to_spike');
    expect(rerankFinalistsHeadToHead).toHaveBeenCalledTimes(1);
    expect(result.data?.candidates.map((c: any) => c.id)).toEqual(['c2', 'c0', 'c1']);
  });
});
