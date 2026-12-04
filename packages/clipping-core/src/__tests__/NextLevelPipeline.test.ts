import {
  ClipRankingEngine,
  STANDARD_PROFILE,
  getContentShapeDurationPolicy,
  CONTENT_SHAPE_DURATION_POLICIES,
  StrategyArena,
  CandidateGenerator,
  MomentQueryMatcher,
  parseMomentPrompt,
  resolveBrandPreset,
  getLanguagePolicy,
  detectFillersAndPauses,
  AutoFlipKinematicEngine,
  buildDeliveryReceipt,
  createCorrelationId,
} from '../index';
import { AuditableEvaluation } from '../evaluation/types';

function makeEval(
  id: string,
  startMs: number,
  endMs: number,
  hook: number,
  text: string
): AuditableEvaluation {
  return {
    correlationId: createCorrelationId('corr-mmr'),
    candidateId: id,
    timestamp: '2026-12-02T00:00:00Z',
    candidate: {
      candidateId: id,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      hook,
      storyCompleteness: 0.8,
      emotion: 0.7,
      visualInterest: 0.7,
      topic: 0.8,
      speakerContext: 0.8,
      confidence: 0.9,
      evidence: [],
      boundaryHints: { start: '', end: '' },
      whySelected: [],
      text,
    } as any,
    debateTrail: { evaluations: [], compositeScore: hook },
    judgeDecision: {
      finalScore: hook,
      confidence: 0.9,
      accept: true,
      fallbackUsed: false,
    },
  };
}

describe('Next-Level Clip Pipeline: MMR Ranking, Duration Policies & StrategyArena', () => {
  it('selects diverse candidates via greedy MMR using interval IoU and transcript-token overlap', () => {
    const evals = [
      makeEval('c1', 0, 30000, 0.95, 'building scalable ai video pipelines with deterministic validation'),
      // Near-duplicate of c1 (overlapping window + identical tokens)
      makeEval('c1_dup', 2000, 32000, 0.93, 'building scalable ai video pipelines with deterministic validation'),
      // Distinct topic starting at 18s (within 30s, but zero interval overlap with 90s+ and distinct tokens)
      makeEval('c2_distinct', 65000, 95000, 0.85, 'podcast audio loudness normalization and speaker diarization'),
    ];

    const plan = ClipRankingEngine.rank(evals, STANDARD_PROFILE, 2);
    expect(plan.renderJobs).toHaveLength(2);
    expect(plan.renderJobs.map((r) => r.candidateId)).toEqual(['c1', 'c2_distinct']);
  });

  it('supports content-shape duration policies beyond 60s and clamps by platform cap', () => {
    expect(CONTENT_SHAPE_DURATION_POLICIES.story.hardMaxSec).toBe(180);

    const shortsStory = getContentShapeDurationPolicy('story', 'shorts_180');
    expect(shortsStory.maxSec).toBe(90);
    expect(shortsStory.hardMaxSec).toBe(180);

    const tiktokStory = getContentShapeDurationPolicy('story', 'tiktok_60');
    expect(tiktokStory.maxSec).toBe(60);
    expect(tiktokStory.hardMaxSec).toBe(60);
  });

  it('StrategyArena rejects unsafe head-clipping crop strategies and selects safe fallback', () => {
    const result = StrategyArena.evaluateStrategies('1080-1920', [
      {
        id: 'active_speaker_track',
        subjectCoverage: 0.92,
        headroomSafety: 0.45, // fails MIN_HEADROOM_SAFETY (0.70)
        captionCollisionFree: 0.90,
        motionSmoothness: 0.85,
        continuityScore: 0.90,
      },
      {
        id: 'fit_letterbox',
        subjectCoverage: 1.0,
        headroomSafety: 1.0,
        captionCollisionFree: 1.0,
        motionSmoothness: 1.0,
        continuityScore: 1.0,
      },
    ]);

    expect(result.winningStrategy.id).toBe('fit_letterbox');
    expect(result.winningStrategy.passedSafetyGate).toBe(true);
    expect(result.constrained).toBe(true);
    expect(result.rankedStrategies[1].rejectionReasons[0]).toContain('HEADROOM_RISK');
  });

  it('never returns an unsafe winner when every candidate fails the safety gate', () => {
    const result = StrategyArena.evaluateStrategies('1080-1920', [
      {
        id: 'active_speaker_track',
        subjectCoverage: 0.40,
        headroomSafety: 0.40,
        captionCollisionFree: 0.40,
        motionSmoothness: 0.90,
        continuityScore: 0.90,
      },
      {
        id: 'split_stack',
        subjectCoverage: 0.60,
        headroomSafety: 0.60,
        captionCollisionFree: 0.60,
        motionSmoothness: 0.90,
        continuityScore: 0.90,
      },
    ]);

    expect(result.winningStrategy.id).toBe('fit_letterbox');
    expect(result.winningStrategy.passedSafetyGate).toBe(true);
    expect(result.winningStrategy.rejectionReasons).toContain('SAFE_FALLBACK_SELECTED');
    expect(result.constrained).toBe(true);
    expect(result.rankedStrategies.every(strategy => !strategy.passedSafetyGate)).toBe(true);
  });

  test('CandidateGenerator honors contentShape duration policies and platform caps', () => {
    const generator = new CandidateGenerator();
    const story = {
      id: 'story-long',
      title: 'Long Story Arc',
      type: 'reveal' as const,
      confidence: 0.9,
      context_required: true,
      boundaries: {
        hook_start: 10,
        climax: 90,
        resolution: 150,
      },
      inferred_emotions: ['curiosity'],
      candidate_ranges: [],
      scores: {
        hook: 0.85,
        context: 0.8,
        emotion: 0.8,
        curiosity: 0.85,
        resolution: 0.8,
        visual: 0.7,
        audio: 0.7,
        retention: 0.85,
        shareability: 0.8,
      },
      eventIds: ['ev-1'],
    };

    const shortsStory = generator.generateCandidates(story, {
      contentShape: 'story',
      platformCap: 'shorts_180',
      sourceDurationSec: 200,
    });
    const shortsCore = shortsStory.candidate_ranges[0];
    expect(shortsCore.end - shortsCore.start).toBeGreaterThan(60);
    expect(shortsCore.end - shortsCore.start).toBeLessThanOrEqual(180);
    expect(shortsCore.end).toBeLessThanOrEqual(200);

    const tiktokStory = generator.generateCandidates(story, {
      contentShape: 'story',
      platformCap: 'tiktok_60',
      sourceDurationSec: 200,
    });
    const tiktokCore = tiktokStory.candidate_ranges[0];
    expect(tiktokCore.end - tiktokCore.start).toBeLessThanOrEqual(60);
  });

  test('ClipRankingEngine consumes typed ClipCandidate.words for retention prediction', () => {
    const evalItem = makeEval('typed-words', 0, 35_000, 0.9, 'Wait until you hear how this happened.');
    evalItem.candidate.words = [
      { word: 'Wait', startMs: 0, endMs: 400 },
      { word: 'until', startMs: 400, endMs: 900 },
      { word: 'you', startMs: 900, endMs: 1200 },
      { word: 'hear', startMs: 1200, endMs: 1700 },
      { word: 'how', startMs: 1700, endMs: 2100 },
      { word: 'this', startMs: 2100, endMs: 2500 },
      { word: 'happened.', startMs: 2500, endMs: 3200 },
    ];

    const plan = ClipRankingEngine.rank([evalItem], STANDARD_PROFILE, 1);
    expect(plan.renderJobs).toHaveLength(1);
    expect(typeof plan.renderJobs[0].viralityIndex).toBe('number');
    expect(typeof plan.renderJobs[0].hookDropoff3sPct).toBe('number');
    expect(plan.renderJobs[0].hookDropoff3sPct).toBeGreaterThanOrEqual(0);
  });

  test('CandidateGenerator emits multimodal visual/audio peak windows for low-dialogue clips', () => {
    const generator = new CandidateGenerator();
    const story = {
      id: 'sports-highlight',
      title: 'Buzzer Beater',
      type: 'goal' as const,
      confidence: 0.9,
      context_required: false,
      boundaries: { hook_start: 5, climax: 25, resolution: 35 },
      inferred_emotions: ['excitement'],
      candidate_ranges: [],
      scores: {
        hook: 0.9, context: 0.6, emotion: 0.9, curiosity: 0.7,
        resolution: 0.85, visual: 0.95, audio: 0.9, retention: 0.88, shareability: 0.92,
      },
      eventIds: ['ev-sports'],
    };

    const result = generator.generateCandidates(story, {
      contentShape: 'insight',
      sourceDurationSec: 120,
      visualEvents: [{ timestampSec: 70, score: 0.96, label: 'game_winning_shot' }],
    });
    const peakRange = result.candidate_ranges.find(r => r.reasoning.includes('Multimodal visual peak window'));
    expect(peakRange).toBeDefined();
    expect(peakRange!.end).toBeLessThanOrEqual(120);
    expect(peakRange!.end).toBeGreaterThan(peakRange!.start);
  });

  test('MomentQueryMatcher parses prompts and re-ranks matching candidates first', () => {
    const query = parseMomentPrompt('find the moment where the guest explains pricing under 45 seconds');
    expect(query.topicKeywords).toContain('pricing');
    expect(query.maxDurationSec).toBe(45);

    const evals = [
      makeEval('intro', 0, 40_000, 0.92, 'Welcome to the show today we talk about coffee.'),
      makeEval('pricing', 50_000, 85_000, 0.78, 'Here is how we structured enterprise pricing and margins.'),
    ];
    const ranked = MomentQueryMatcher.filterAndRank(evals, query);
    expect(ranked[0].evaluation.candidate.candidateId).toBe('pricing');
    expect(ranked[0].match.matchedKeywords).toContain('pricing');
    expect(ranked[0].match.durationMatched).toBe(true);
  });

  test('resolveBrandPreset and getLanguagePolicy provide safe defaults and multilingual line policies', () => {
    const preset = resolveBrandPreset({ name: 'Creator Pro', audioNormalizationLufs: -100 });
    expect(preset.audioNormalizationLufs).toBe(-24);
    expect(preset.defaultFormatProfile).toBe('1080-1920');

    const arPolicy = getLanguagePolicy('ar-SA');
    expect(arPolicy.rtl).toBe(true);
    expect(arPolicy.fontFallback).toBe('Noto Sans Arabic');

    const jaPolicy = getLanguagePolicy('ja');
    expect(jaPolicy.maxCharsPerLine).toBe(10);
  });

  test('detectFillersAndPauses detects language fillers and long pauses', () => {
    const analysis = detectFillersAndPauses(
      [
        { word: 'Um,', start: 0.0, end: 0.3 },
        { word: 'actually', start: 0.35, end: 0.7 },
        { word: 'here', start: 1.5, end: 1.8 },
        { word: 'is', start: 1.8, end: 2.0 },
        { word: 'why.', start: 2.0, end: 2.4 },
      ],
      { language: 'en', minPauseSec: 0.6 }
    );
    expect(analysis.fillerIndices).toEqual([0, 1]);
    expect(analysis.pauseRanges).toHaveLength(1);
    expect(analysis.pauseRanges[0].durationSec).toBeCloseTo(0.8, 2);
    expect(analysis.keptWords.map(w => w.word)).toEqual(['here', 'is', 'why.']);

    const gamingPolicy = getContentShapeDurationPolicy('gaming');
    expect(gamingPolicy.minSec).toBe(10);
    expect(gamingPolicy.maxSec).toBe(60);
  });

  test('AutoFlipKinematicEngine carries over targetSubjectId during brief occlusion <= 400ms', () => {
    const plan = AutoFlipKinematicEngine.planReframing(
      [
        { timestampMs: 0, faces: [{ id: 'spk_1', bbox: { x: 200, y: 150, width: 180, height: 180 }, confidence: 0.95, mar: 0.5, isSpeaking: true }] },
        { timestampMs: 250, faces: [] }, // brief occlusion <= 400ms
        { timestampMs: 500, faces: [{ id: 'spk_1', bbox: { x: 210, y: 150, width: 180, height: 180 }, confidence: 0.95, mar: 0.5, isSpeaking: true }] },
      ],
      1920,
      1080,
      { targetWidth: 1080, targetHeight: 1920 }
    );
    expect(plan.keyframes.length).toBeGreaterThanOrEqual(2);
    expect(plan.keyframes.every(kf => kf.targetSubjectId === 'spk_1')).toBe(true);

    const receipt = buildDeliveryReceipt({
      clipId: 'clip-1',
      jobId: 'job-1',
      formatProfileId: '1080-1920',
      observedWidth: 1080,
      observedHeight: 1920,
      observedDurationSec: 30,
      hasVideoStream: true,
      hasAudioStream: true,
      hasFtyp: true,
      mimeType: 'video/mp4',
      supportsRange206: true,
      captionVerified: true,
      thumbnailVerified: true,
    });
    expect(receipt.schemaVersion).toBe('1.0.0');
    expect(receipt.validatedAt).toBeTruthy();
  });
});
