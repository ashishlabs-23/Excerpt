import { CandidateClusterer } from '../CandidateClusterer';
import { RawClipCandidate } from '../../../types/pipeline';

describe('CandidateClusterer', () => {
  let clusterer: CandidateClusterer;

  beforeEach(() => {
    clusterer = new CandidateClusterer();
  });

  it('clusters overlapping candidates and retains the candidate with highest confidence', () => {
    const candidates: RawClipCandidate[] = [
      {
        start_time: 10,
        end_time: 30,
        hook: 'Secret trick for productivity',
        payoff: 'Time management rule',
        emotion: 'informative',
        curiosity_gap: 'What is the trick?',
        visual_importance: 0.7,
        confidence: 0.82,
        summary: 'Speaker explains the five minute rule for productivity in deep detail',
      },
      {
        start_time: 12,
        end_time: 32, // high overlap with candidate 1 (18s / 20s = 0.90)
        hook: 'A 5-minute rule that changes work',
        payoff: 'Work efficiency secret',
        emotion: 'informative',
        curiosity_gap: 'Why 5 minutes?',
        visual_importance: 0.75,
        confidence: 0.94, // Higher confidence
        summary: 'Speaker explains the five minute rule for personal productivity and focus',
      },
    ];

    const result = clusterer.clusterCandidates(candidates);
    expect(result).toHaveLength(1);
    expect(result[0].confidence).toBe(0.94);
    expect(result[0].hook).toBe('A 5-minute rule that changes work');
  });

  it('correctly tokenizes words using /\\W+/ and clusters candidates with moderate overlap and high semantic similarity', () => {
    const candidates: RawClipCandidate[] = [
      {
        start_time: 10,
        end_time: 40,
        hook: 'Building a billion dollar startup',
        payoff: 'Key insight for growth',
        emotion: 'inspiring',
        curiosity_gap: 'How to scale?',
        visual_importance: 0.8,
        confidence: 0.75,
        summary: 'How founders scale revenue and hire the best engineering team quickly',
      },
      {
        start_time: 32,
        end_time: 62, // Overlap is 8s / 30s = ~0.267 (>0.2)
        hook: 'Hiring startup engineers',
        payoff: 'Team building secret',
        emotion: 'analytical', // Different emotion, relying on text similarity
        curiosity_gap: 'Who to hire?',
        visual_importance: 0.7,
        confidence: 0.88,
        // Highly overlapping vocabulary: "founders scale revenue and hire the best engineering team quickly"
        summary: 'Founders scale revenue and hire the best engineering team in modern tech',
      },
    ];

    const result = clusterer.clusterCandidates(candidates);
    // With proper /\W+/ tokenization, Jaccard similarity is > 0.60, so candidates cluster together
    expect(result).toHaveLength(1);
    expect(result[0].confidence).toBe(0.88);
  });

  it('keeps temporally disjoint candidates in separate clusters', () => {
    const candidates: RawClipCandidate[] = [
      {
        start_time: 0,
        end_time: 20,
        hook: 'Opening hook',
        payoff: 'First payoff',
        emotion: 'exciting',
        curiosity_gap: 'Gap 1',
        visual_importance: 0.6,
        confidence: 0.8,
        summary: 'Introduction to market trends in 2026',
      },
      {
        start_time: 100,
        end_time: 120,
        hook: 'Closing remarks',
        payoff: 'Final advice',
        emotion: 'calm',
        curiosity_gap: 'Gap 2',
        visual_importance: 0.5,
        confidence: 0.85,
        summary: 'Concluding suggestions for next quarter investments',
      },
    ];

    const result = clusterer.clusterCandidates(candidates);
    expect(result).toHaveLength(2);
  });

  it('handles Unicode summaries, zero-duration candidates, and undefined emotions without false merges', () => {
    const candidates: RawClipCandidate[] = [
      {
        start_time: 10,
        end_time: 10, // zero duration guard
        hook: 'Zero dur',
        payoff: 'None',
        emotion: undefined as any,
        curiosity_gap: '',
        visual_importance: 0.5,
        confidence: 0.4,
        summary: 'पहला विषय भारत तकनीक और विकास',
      },
      {
        start_time: 10,
        end_time: 40,
        hook: 'Hindi hook 1',
        payoff: 'Payoff 1',
        emotion: undefined as any,
        curiosity_gap: '',
        visual_importance: 0.7,
        confidence: 0.9,
        summary: 'स्टार्टअप संस्थापक राजस्व और टीम निर्माण रणनीति',
      },
      {
        start_time: 32,
        end_time: 62, // moderate overlap (8s/30s = 0.267) + high Hindi Jaccard
        hook: 'Hindi hook 2',
        payoff: 'Payoff 2',
        emotion: undefined as any,
        curiosity_gap: '',
        visual_importance: 0.6,
        confidence: 0.7,
        summary: 'स्टार्टअप संस्थापक राजस्व और टीम निर्माण रणनीति विस्तार',
      },
    ];

    const result = clusterer.clusterCandidates(candidates);
    expect(result).toHaveLength(2);
    expect(result[0].confidence).toBe(0.9);
  });
});
