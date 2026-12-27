export interface ScoredSegment {
  startMs: number;
  endMs: number;
  durationMs: number;
  
  // AI Scores (0.0 to 1.0)
  hookStrength: number;
  narrativeCompleteness: number;
  emotionalPeak: number;
  informationDensity: number;
  curiosityGap: number;
  visualInterest: number;
  speakerDynamics: number;
  topicCoherence: number;
  standaloneComprehensibility: number;
  ctaValueDensity: number;

  // Composite/Total score
  totalScore: number;
}

export interface CandidateWordToken {
  word: string;
  /** Millisecond timestamps (preferred canonical unit) */
  startMs?: number;
  endMs?: number;
  /** Second timestamps (legacy compatibility; ignored if startMs/endMs present) */
  start?: number;
  end?: number;
}

export interface ClipCandidate {
  candidateId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  
  // Rationale components
  hook: number;
  storyCompleteness: number;
  speakerContext: number;
  emotion: number;
  visualInterest: number;
  topic: number;
  informationDensity?: number;
  platformFit?: number;
  novelty?: number;
  /** Optional normalized [0..1] YouTube most-replayed / chat-activity score */
  heatmapScore?: number;
  
  confidence: number;
  evidence: string[]; // text/transcript fragments used as evidence
  words?: CandidateWordToken[];
  text?: string;
  boundaryHints: { // precise crop hints
    start: string;
    end: string;
  };
  whySelected: string[]; // explainable reasoning array
}

export interface CandidateConstraints {
  minDurationMs: number;
  maxDurationMs: number;
  acceptanceThreshold: number; // 0.0 to 1.0
  requestCount: number;
  allowAdaptiveRelaxation?: boolean;
}
