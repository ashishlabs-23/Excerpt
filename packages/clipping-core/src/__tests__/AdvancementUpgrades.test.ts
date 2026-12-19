import { ReadabilityGuard } from '../captions/ReadabilityGuard';
import { CaptionStyle } from '../captions/types';
import { detectFillersAndPauses } from '../captions/FillerAndPauseDetector';
import { AutoFlipKinematicEngine, AutoFlipPerceptionFrame } from '../director/AutoFlipKinematicEngine';
import { ConversationalPingPongDirector } from '../director/ConversationalPingPongDirector';
import { AcousticBoundarySnapper } from '../candidates/AcousticBoundarySnapper';
import { PeakCutTeaserEngine } from '../candidates/PeakCutTeaserEngine';
import { CandidateGenerator } from '../candidates/CandidateGenerator';
import { ClipRankingEngine } from '../ranking/ClipRankingEngine';
import { RetentionPredictor } from '../ranking/RetentionPredictor';
import { getLanguagePolicy } from '../captions/LanguagePolicy';

describe('Peak-Level Advancement Upgrades', () => {
  describe('1. ReadabilityGuard', () => {
    const config = {
      name: CaptionStyle.MINIMAL,
      supportedScripts: ['LATIN' as const],
      maxLineLength: 8,
      maxWordsPerSecond: 4,
      safeZone: { topPercent: 10, bottomPercent: 15, leftPercent: 10, rightPercent: 10 },
      features: {
        activeWordHighlighting: false,
        speakerColors: false,
        emphasis: false,
        emoji: false,
      },
    };

    it('guards against zero-duration words without prematurely emitting 0ms cards', () => {
      const words = [
        { text: 'Yes.', startMs: 1000, endMs: 1000 },
        { text: 'Now', startMs: 1000, endMs: 1500 },
        { text: 'go.', startMs: 1500, endMs: 2200 },
      ];
      const groups = ReadabilityGuard.applyReadabilityDensity(words, config);
      expect(groups.length).toBeGreaterThanOrEqual(1);
      // First group must NOT be a standalone zero-duration card
      expect(groups[0].length).toBeGreaterThan(1);
    });

    it('enforces minDurationMs even across strong punctuation breaks', () => {
      const words = [
        { text: 'Yes.', startMs: 0, endMs: 200 },
        { text: 'That', startMs: 200, endMs: 600 },
        { text: 'works.', startMs: 600, endMs: 1100 },
      ];
      const groups = ReadabilityGuard.applyReadabilityDensity(words, config, {
        minDurationMs: 833,
      });
      const firstDur = groups[0][groups[0].length - 1].endMs - groups[0][0].startMs;
      expect(firstDur).toBeGreaterThanOrEqual(833);
    });

    it('enforces maxCharsPerSecond and scores syntactic breaks', () => {
      expect(ReadabilityGuard.scoreBreakPoint({ text: 'end.', startMs: 0, endMs: 100 })).toBe(10);
      expect(
        ReadabilityGuard.scoreBreakPoint(
          { text: 'the', startMs: 0, endMs: 100 },
          { text: 'cat', startMs: 100, endMs: 200 }
        )
      ).toBeLessThan(0);

      const words = [
        { text: 'extraordinary', startMs: 0, endMs: 300 },
        { text: 'information', startMs: 300, endMs: 600 },
        { text: 'now', startMs: 600, endMs: 1800 },
      ];
      const groups = ReadabilityGuard.applyReadabilityDensity(words, config, {
        maxCharsPerSecond: 17,
        preferSyntacticBreaks: true,
      });
      expect(groups.length).toBe(1);
    });
  });

  describe('2. AutoFlipKinematicEngine', () => {
    it('does not trigger a false shot cut when detector array order swaps for tracked IDs', () => {
      const frames: AutoFlipPerceptionFrame[] = [
        {
          timestampMs: 0,
          faces: [
            { id: 'a', bbox: { x: 200, y: 200, width: 150, height: 150 }, confidence: 0.9, isSpeaking: true },
            { id: 'b', bbox: { x: 1400, y: 200, width: 150, height: 150 }, confidence: 0.9 },
          ],
        },
        {
          timestampMs: 100,
          faces: [
            { id: 'b', bbox: { x: 1405, y: 200, width: 150, height: 150 }, confidence: 0.9 },
            { id: 'a', bbox: { x: 205, y: 200, width: 150, height: 150 }, confidence: 0.9, isSpeaking: true },
          ],
        },
      ];
      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080);
      expect(plan.shotCount).toBe(1);
    });

    it('detects a real shot cut when the primary speaker jumps >40% even if a background ID stays static', () => {
      const frames: AutoFlipPerceptionFrame[] = [
        {
          timestampMs: 0,
          faces: [
            { id: 'speaker', bbox: { x: 100, y: 200, width: 250, height: 250 }, confidence: 0.95, isSpeaking: true },
            { id: 'bg', bbox: { x: 900, y: 300, width: 80, height: 80 }, confidence: 0.6 },
          ],
        },
        {
          timestampMs: 100,
          faces: [
            { id: 'speaker', bbox: { x: 1500, y: 200, width: 250, height: 250 }, confidence: 0.95, isSpeaking: true },
            { id: 'bg', bbox: { x: 900, y: 300, width: 80, height: 80 }, confidence: 0.6 },
          ],
        },
      ];
      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080);
      expect(plan.shotCount).toBe(2);
    });

    it('supports optional ONE_EURO adaptive smoothing mode with bounded kinematics', () => {
      const frames: AutoFlipPerceptionFrame[] = Array.from({ length: 10 }, (_, i) => ({
        timestampMs: i * 100,
        faces: [
          {
            id: 'a',
            bbox: { x: 400 + i * 30 + (i % 2 === 0 ? 5 : -5), y: 250, width: 180, height: 180 },
            confidence: 0.9,
          },
        ],
      }));
      const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
        smoothingMode: 'ONE_EURO',
        oneEuroMinCutoffHz: 1.0,
        oneEuroBeta: 0.007,
      });
      expect(plan.keyframes.length).toBe(10);
      expect(plan.maxObservedVelocityPxPerSec).toBeLessThanOrEqual(650);
    });
  });

  describe('3. AcousticBoundarySnapper', () => {
    it('matches cloned targetWord objects by timestamp in calculateFeasibleStartInterval', () => {
      const words = [
        { word: 'first', start: 0.0, end: 0.5 },
        { word: 'second', start: 0.8, end: 1.2 },
      ];
      const clonedTarget = { ...words[1] };
      const res = AcousticBoundarySnapper.calculateFeasibleStartInterval(clonedTarget, words);
      expect(res.lowerBound).toBe(0.58);
      expect(res.upperBound).toBe(0.78);
      expect(res.isFeasible).toBe(true);
    });

    it('snaps to the closest eligible shot boundary outside active speech words', () => {
      const words = [
        { word: 'hello', start: 10.5, end: 11.0 },
        { word: 'world', start: 25.0, end: 25.5 },
      ];
      const res = AcousticBoundarySnapper.snap(10.5, 25.5, words, [], {
        minDurationSec: 10,
        maxDurationSec: 30,
        shotBoundariesSec: [10.0, 10.25, 26.0, 25.85], // unsorted; closest valid start=10.25, end=25.85
      });
      expect(res.startSnappedTo).toBe('shot_boundary');
      expect(res.startSec).toBe(10.25);
      expect(res.endSnappedTo).toBe('shot_boundary');
      expect(res.endSec).toBe(25.85);
    });
  });

  describe('5. PeakCutTeaserEngine', () => {
    it('ranks all verbal hook slices and respects avoidClimaxRepeat', () => {
      const words = [
        // 0..10s baseline filler words (20 words)
        ...Array.from({ length: 12 }, (_, i) => ({
          word: 'word',
          start: i * 0.5,
          end: i * 0.5 + 0.4,
        })),
        // Weak early climax slice (~6s-8.5s)
        { word: 'wait', start: 7.0, end: 7.4 },
        { word: 'this', start: 7.4, end: 7.8 },
        { word: 'is', start: 7.8, end: 8.2 },
        { word: 'a', start: 8.2, end: 8.6 },
        { word: 'small', start: 8.6, end: 9.0 },
        { word: 'thing', start: 9.0, end: 9.4 },
        // Stronger later climax slice (~12s-14.4s) with question + number + contrast
        { word: 'but', start: 12.0, end: 12.4 },
        { word: 'why', start: 12.4, end: 12.8 },
        { word: 'did', start: 12.8, end: 13.2 },
        { word: '99%', start: 13.2, end: 13.6 },
        { word: 'get', start: 13.6, end: 14.0 },
        { word: 'wrong?', start: 14.0, end: 14.4 },
        // Trailing payoff words
        { word: 'here', start: 15.0, end: 15.5 },
        { word: 'is', start: 15.5, end: 16.0 },
        { word: 'answer', start: 16.0, end: 16.5 },
      ];

      const plan = PeakCutTeaserEngine.buildTeaserPlan(
        { candidateId: 'c1', startSec: 0, endSec: 17, initialScore: 0.7 },
        words,
        [],
        { avoidClimaxRepeat: true }
      );

      expect(plan.hasTeaserHook).toBe(true);
      expect(plan.resequencedSegments[0].sourceStartSec).toBe(12.0);
      expect(plan.resequencedSegments.length).toBe(3); // TEASER_HOOK, NARRATIVE_SETUP, CORE_PAYOFF
      expect(plan.spoilerRisk).toBe('MEDIUM');
      // Setup ends at teaser start; payoff begins at teaser end
      expect(plan.resequencedSegments[1].sourceEndSec).toBe(12.0);
      expect(plan.resequencedSegments[2].sourceStartSec).toBe(14.4);
    });
  });

  describe('6. ConversationalPingPongDirector', () => {
    it('drops isolated 300ms backchannels even when the same speaker talks later after another speaker', () => {
      const realTurns = [
        { speakerId: 'A', startMs: 0, endMs: 4000, confidence: 0.9 },
        { speakerId: 'B', startMs: 1000, endMs: 1300, confidence: 0.9 }, // 300ms backchannel
        { speakerId: 'A', startMs: 4100, endMs: 8000, confidence: 0.9 },
        { speakerId: 'B', startMs: 8200, endMs: 10000, confidence: 0.9 },
      ];
      const result = ConversationalPingPongDirector.directConversation(realTurns, [], 10000);
      expect(result.splitScreenRatio).toBe(0);
    });
  });

  describe('7. FillerAndPauseDetector', () => {
    it('detects repeated-word stutters, keeps pure numeric repeats, and adapts pause threshold', () => {
      const words = [
        { word: 'the', start: 0.0, end: 0.2 },
        { word: 'the', start: 0.25, end: 0.45 },
        { word: '2020', start: 0.5, end: 0.8 },
        { word: '2020', start: 0.85, end: 1.15 },
        { word: 'report', start: 1.2, end: 1.5 },
        { word: 'showed', start: 2.0, end: 2.3 }, // 0.5s gap (> 4 * 0.05s = 0.2s clamped to 0.35s)
      ];
      const analysis = detectFillersAndPauses(words, { adaptivePause: true });
      expect(analysis.repetitionIndices).toEqual([0]);
      expect(analysis.keptWords.map(w => w.word)).toEqual(['the', '2020', '2020', 'report', 'showed']);
      expect(analysis.effectiveMinPauseSec).toBe(0.35);
      expect(analysis.pauseRanges.length).toBe(1);
    });
  });

  describe('8. ClipRankingEngine', () => {
    it('re-normalizes weights across present signals and emits retentionRiskFlags', () => {
      const evalA: any = {
        candidateId: 'a',
        candidate: {
          candidateId: 'a',
          startMs: 0,
          endMs: 15000,
          hook: 0.5,
          storyCompleteness: 0.5,
          emotion: 0.5,
          visualInterest: 0.5,
          topic: 0.5,
          speakerContext: 0.5,
          // informationDensity, platformFit, novelty omitted intentionally
          words: [],
        },
        judgeDecision: { accept: true, confidence: 0.9 },
      };

      const profile: any = {
        id: 'p1',
        version: '1.0',
        description: 'test',
        weights: {
          hook: 0.2,
          story: 0.1,
          emotion: 0.1,
          visualInterest: 0.1,
          informationDensity: 0.2,
          topicRelevance: 0.1,
          speakerQuality: 0.1,
          platformFit: 0.05,
          novelty: 0.05,
        },
        diversity: { timeDiversityPenalty: 0.3, topicDiversityPenalty: 0.3 },
      };

      const plan = ClipRankingEngine.rank([evalA], profile, 1);
      // Since every PRESENT signal is 0.5, re-normalized composite score must be exactly 0.5
      // (old code injected 0.8/0.7/0.6 and inflated the score)
      expect(plan.renderJobs[0].rankingScore).toBeCloseTo(0.5, 6);
      expect(Array.isArray(plan.renderJobs[0].retentionRiskFlags)).toBe(true);
      expect(typeof plan.renderJobs[0].selectionRationale).toBe('string');
    });
  });

  describe('9. RetentionPredictor', () => {
    it('applies non-linear hook decay and switch-fatigue penalty while keeping dR/dt <= 0', () => {
      const words = Array.from({ length: 40 }, (_, i) => ({
        word: 'word',
        start: i * 0.4,
        end: i * 0.4 + 0.3,
      }));
      const base = RetentionPredictor.predictRetention({
        durationSec: 16,
        words,
        initialHookScore: 0.5,
      });
      const fatigued = RetentionPredictor.predictRetention({
        durationSec: 16,
        words,
        initialHookScore: 0.5,
        activeSpeakerSwitchTimes: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14], // sustained > 2 switches per 4s window
      });

      // Hook drops more in second 1 than in second 3
      const drop1 = base.retentionCurve[0].retentionPct - base.retentionCurve[1].retentionPct;
      const drop3 = base.retentionCurve[2].retentionPct - base.retentionCurve[3].retentionPct;
      expect(drop1).toBeGreaterThan(drop3);

      // Local slope during sustained over-cutting is strictly steeper than baseline
      expect(fatigued.retentionCurve[10].retentionPct).toBeLessThanOrEqual(
        base.retentionCurve[10].retentionPct + 2.0
      );
      expect(fatigued.retentionCurve[14].retentionPct).toBeLessThan(
        base.retentionCurve[14].retentionPct
      );

      // Curve remains monotonically non-increasing
      for (let i = 1; i < fatigued.retentionCurve.length; i++) {
        expect(fatigued.retentionCurve[i].retentionPct).toBeLessThanOrEqual(
          fatigued.retentionCurve[i - 1].retentionPct
        );
      }
    });
  });

  describe('10. CandidateGenerator', () => {
    it('penalizes sponsor boilerplate without falsely penalizing words like "merchant"', () => {
      const makeWords = (tokens: string[]) =>
        tokens.map((w, i) => ({ word: w, start: i * 0.5, end: i * 0.5 + 0.4 }));

      const sponsor = CandidateGenerator.discoverSalientWindows(
        makeWords([
          'this', 'video', 'is', 'sponsored', 'by', 'acme', 'use', 'promo', 'code', 'now',
          'one', 'two', 'three', 'four', 'five', 'six',
        ]),
        { windowDurationSec: 10, minWordsPerWindow: 10 }
      );
      const clean = CandidateGenerator.discoverSalientWindows(
        makeWords([
          'this', 'merchant', 'sold', 'rare', 'books', 'in', '1999', 'for', 'over', '500%',
          'one', 'two', 'three', 'four', 'five', 'six',
        ]),
        { windowDurationSec: 10, minWordsPerWindow: 10 }
      );

      expect(clean[0].saliencyScore).toBeGreaterThan(sponsor[0].saliencyScore);
    });

    it('handles zero-duration segments safely without NaN/Infinity overlap', () => {
      const segs: any[] = [
        {
          startMs: 10000,
          endMs: 10000,
          durationMs: 0,
          hookStrength: 0.8,
          narrativeCompleteness: 0.8,
          emotionalPeak: 0.8,
          informationDensity: 0.8,
          curiosityGap: 0.8,
          visualInterest: 0.8,
          speakerDynamics: 0.8,
          topicCoherence: 0.8,
          standaloneComprehensibility: 0.8,
          ctaValueDensity: 0.8,
          totalScore: 0.8,
        },
        {
          startMs: 10000,
          endMs: 25000,
          durationMs: 15000,
          hookStrength: 0.9,
          narrativeCompleteness: 0.9,
          emotionalPeak: 0.9,
          informationDensity: 0.9,
          curiosityGap: 0.9,
          visualInterest: 0.9,
          speakerDynamics: 0.9,
          topicCoherence: 0.9,
          standaloneComprehensibility: 0.9,
          ctaValueDensity: 0.9,
          totalScore: 0.9,
        },
      ];
      const candidates = CandidateGenerator.generate(segs, {
        minDurationMs: 0,
        maxDurationMs: 30000,
        acceptanceThreshold: 0.5,
        requestCount: 5,
      });
      expect(candidates.length).toBe(2);
    });

    it('handles unsorted words and Unicode tokens in discoverSalientWindows', () => {
      const unsortedWords = [
        { word: 'तीन', start: 4.0, end: 4.4 },
        { word: 'why?', start: 0.0, end: 0.5 },
        { word: 'एक', start: 1.0, end: 1.4 },
        { word: 'दो', start: 2.0, end: 2.4 },
        { word: 'चार', start: 3.0, end: 3.4 },
      ];
      const windows = CandidateGenerator.discoverSalientWindows(unsortedWords, {
        windowDurationSec: 5,
        minWordsPerWindow: 3,
      });
      expect(windows.length).toBeGreaterThanOrEqual(1);
      expect(Number.isFinite(windows[0].wordsPerMinute)).toBe(true);
      expect(windows[0].hookKeywordCount).toBeGreaterThanOrEqual(1);
    });

    it('keeps a minimum score floor in adaptive relaxation branch 2', () => {
      const lowScoreSeg: any = {
        startMs: 0,
        endMs: 4000,
        durationMs: 4000,
        hookStrength: 0.01,
        narrativeCompleteness: 0.01,
        emotionalPeak: 0.01,
        informationDensity: 0.01,
        curiosityGap: 0.01,
        visualInterest: 0.01,
        speakerDynamics: 0.01,
        topicCoherence: 0.01,
        standaloneComprehensibility: 0.01,
        ctaValueDensity: 0.01,
        totalScore: 0.02,
      };
      expect(() =>
        CandidateGenerator.generate([lowScoreSeg], {
          minDurationMs: 5000,
          maxDurationMs: 30000,
          acceptanceThreshold: 0.7,
          requestCount: 1,
          allowAdaptiveRelaxation: true,
        })
      ).toThrow();
    });
  });

  describe('11. Unicode MMR, Timestamp Rebasing, Short Retention & LanguagePolicy', () => {
    const profile: any = {
      id: 'p1',
      version: '1.0',
      description: 'test',
      weights: {
        hook: 0.5,
        story: 0.5,
        emotion: 0,
        visualInterest: 0,
        informationDensity: 0,
        topicRelevance: 0,
        speakerQuality: 0,
        platformFit: 0,
        novelty: 0,
      },
      diversity: { timeDiversityPenalty: 0.2, topicDiversityPenalty: 0.6 },
    };

    it('preserves raw composite score on RenderJob.rankingScore and supports Unicode MMR tokens', () => {
      const makeEval = (id: string, startMs: number, hook: number, text: string): any => ({
        candidateId: id,
        candidate: {
          candidateId: id,
          startMs,
          endMs: startMs + 15000,
          durationMs: 15000,
          hook,
          storyCompleteness: hook,
          emotion: 0,
          visualInterest: 0,
          topic: 0,
          speakerContext: 0,
          confidence: hook,
          evidence: [],
          boundaryHints: { start: 'cut_on_sentence', end: 'cut_on_breath' },
          whySelected: [],
          text,
        },
        judgeDecision: { accept: true, confidence: 0.9 },
      });

      const plan = ClipRankingEngine.rank(
        [
          makeEval('a', 0, 0.9, '日本語 テスト クリップ 動画'),
          makeEval('b', 100000, 0.85, '日本語 テスト クリップ 動画'),
          makeEval('c', 200000, 0.82, '完全 異なる 内容 トピック'),
        ],
        profile,
        2
      );

      // 'c' should beat duplicate 'b' via Unicode MMR diversity
      expect(plan.renderJobs.map(j => j.candidateId)).toEqual(['a', 'c']);
      // Raw composite score must be preserved (0.82, NOT MMR-penalized score)
      expect(plan.renderJobs[1].rankingScore).toBeCloseTo(0.82, 5);
    });

    it('rebases absolute word timestamps relative to clip startMs', () => {
      const words = Array.from({ length: 12 }, (_, i) => ({
        word: `w${i}`,
        start: 60 + i * 0.25,
        end: 60 + i * 0.25 + 0.2,
      }));
      const evalAbs: any = {
        candidateId: 'abs',
        candidate: {
          candidateId: 'abs',
          startMs: 60000,
          endMs: 75000,
          durationMs: 15000,
          hook: 0.85,
          storyCompleteness: 0.85,
          emotion: 0.8,
          visualInterest: 0.8,
          topic: 0.8,
          speakerContext: 0.8,
          confidence: 0.85,
          evidence: [],
          boundaryHints: { start: 'cut_on_sentence', end: 'cut_on_breath' },
          whySelected: [],
          words,
        },
        judgeDecision: { accept: true, confidence: 0.9 },
      };

      const evalRel: any = {
        ...evalAbs,
        candidateId: 'rel',
        candidate: {
          ...evalAbs.candidate,
          candidateId: 'rel',
          words: words.map(w => ({ ...w, start: w.start - 60, end: w.end - 60 })),
        },
      };

      const planAbs = ClipRankingEngine.rank([evalAbs], profile, 1);
      const planRel = ClipRankingEngine.rank([evalRel], profile, 1);

      expect(planAbs.renderJobs[0].hookDropoff3sPct).toBe(planRel.renderJobs[0].hookDropoff3sPct);
      expect(planAbs.renderJobs[0].viralityIndex).toBe(planRel.renderJobs[0].viralityIndex);
    });

    it('clamps RetentionPredictor hook lookup when duration < 3s and uses active speech WPM', () => {
      const shortRes = RetentionPredictor.predictRetention({
        durationSec: 2,
        words: [
          { word: 'fast', start: 0, end: 0.3 },
          { word: 'hook', start: 0.3, end: 0.6 },
        ],
        initialHookScore: 0.8,
      });
      expect(shortRes.hookDropoff3sPct).toBe(shortRes.retentionCurve[shortRes.retentionCurve.length - 1].retentionPct);

      const withGap = RetentionPredictor.predictRetention({
        durationSec: 20,
        words: Array.from({ length: 25 }, (_, i) => ({ word: 'w', start: i * 0.4, end: i * 0.4 + 0.3 })),
        deadAirGaps: [{ start: 10, end: 20 }],
      });
      const withoutGap = RetentionPredictor.predictRetention({
        durationSec: 20,
        words: Array.from({ length: 25 }, (_, i) => ({ word: 'w', start: i * 0.4, end: i * 0.4 + 0.3 })),
      });
      expect(withGap.pacingMetrics.wordsPerMinute).toBeGreaterThan(withoutGap.pacingMetrics.wordsPerMinute);
    });

    it('keeps "actually" in LanguagePolicy fillers (per contract) and marks fallback', () => {
      const en = getLanguagePolicy('en');
      expect(en.fillerWords).toContain('actually');
      expect(en.isFallback).toBeUndefined();

      const unknown = getLanguagePolicy('xx-UNKNOWN');
      expect(unknown.code).toBe('en');
      expect(unknown.isFallback).toBe(true);
    });
  });
});
