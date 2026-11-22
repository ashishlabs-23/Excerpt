/**
 * fixtures/index.ts — Canonical Reusable Test Fixtures for Excerpt E2E Test Suite.
 *
 * Provides:
 *   - Pure MediaProbeData fixtures (1080-1920, 1920-1080, 4K, silent, corrupt)
 *   - Canonical RenderPlan & ClipProject mock builders
 *   - TalkNet MAR active speaker timelines
 *   - ITU-R BS.1770-4 loudness arrays and prosodic word token streams
 *   - Class 1 geometric validation frame fixtures
 */

import { MediaProbeData, SyntheticMediaGenerator } from '../harness/SyntheticMediaGenerator';
import { FrameGeometryInput } from '../harness/Class1GateValidator';

// ============================================================================
// 1. MEDIA PROBE FIXTURES
// ============================================================================

export const FIXTURE_PROBE_VERTICAL_1080P: MediaProbeData = SyntheticMediaGenerator.generateMediaProbeData('1080-1920');

export const FIXTURE_PROBE_LANDSCAPE_1080P: MediaProbeData = SyntheticMediaGenerator.generateMediaProbeData('1920-1080');

export const FIXTURE_PROBE_4K_60FPS: MediaProbeData = SyntheticMediaGenerator.generateMediaProbeData('4k');

export const FIXTURE_PROBE_SILENT: MediaProbeData = SyntheticMediaGenerator.generateMediaProbeData('silent');

export const FIXTURE_PROBE_CORRUPT: MediaProbeData = SyntheticMediaGenerator.generateMediaProbeData('corrupt');

// ============================================================================
// 2. RENDER PLAN FIXTURES
// ============================================================================

export interface MockRenderJobPlan {
  id: string;
  clipId: string;
  aspectRatio: '1080-1920' | '1920-1080';
  format: 'mp4';
  quality: 'high' | 'draft' | 'quality';
  generationMode?: 'draft' | 'quality';
  expectedOutputs: {
    video: boolean;
    thumbnail: boolean;
    subtitle: boolean;
  };
}

export interface MockRenderPlan {
  jobId: string;
  requestedClips: number;
  acceptedCandidates: number;
  renderJobs: MockRenderJobPlan[];
  expectedArtifacts: number;
  deliveryPolicy: {
    allowPartialDelivery: boolean;
    minSuccessfulClips: number;
  };
  captionPolicy?: {
    required: boolean;
    style?: string;
    allowUncaptionedFallback?: boolean;
  };
  createdAt: string;
}

export function createMockRenderPlan(overrides: Partial<MockRenderPlan> = {}): MockRenderPlan {
  const jobId = overrides.jobId ?? `job_test_${Date.now()}`;
  const count = overrides.requestedClips ?? 3;

  const renderJobs: MockRenderJobPlan[] = Array.from({ length: count }, (_, idx) => ({
    id: `render_${jobId}_clip_${idx + 1}`,
    clipId: `clip_${idx + 1}`,
    aspectRatio: '1080-1920',
    format: 'mp4',
    quality: 'quality',
    generationMode: 'quality',
    expectedOutputs: {
      video: true,
      thumbnail: true,
      subtitle: true,
    },
  }));

  return {
    jobId,
    requestedClips: count,
    acceptedCandidates: count,
    renderJobs,
    expectedArtifacts: count * 2,
    deliveryPolicy: {
      allowPartialDelivery: true,
      minSuccessfulClips: 1,
    },
    captionPolicy: {
      required: true,
      style: 'submagic',
      allowUncaptionedFallback: false,
    },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

export const FIXTURE_RENDER_PLAN_VERTICAL_QUALITY = createMockRenderPlan({
  jobId: 'job_fixture_vertical_001',
  requestedClips: 3,
});

export const FIXTURE_RENDER_PLAN_LANDSCAPE_QUALITY = createMockRenderPlan({
  jobId: 'job_fixture_landscape_001',
  requestedClips: 2,
  renderJobs: [
    {
      id: 'render_landscape_1',
      clipId: 'clip_land_1',
      aspectRatio: '1920-1080',
      format: 'mp4',
      quality: 'quality',
      generationMode: 'quality',
      expectedOutputs: { video: true, thumbnail: true, subtitle: true },
    },
    {
      id: 'render_landscape_2',
      clipId: 'clip_land_2',
      aspectRatio: '1920-1080',
      format: 'mp4',
      quality: 'quality',
      generationMode: 'quality',
      expectedOutputs: { video: true, thumbnail: true, subtitle: true },
    },
  ],
});

// ============================================================================
// 3. CLIP PROJECT FIXTURES
// ============================================================================

export interface MockClipProject {
  id: string;
  projectId: string;
  jobId: string;
  sourceMediaId: string;
  version: number;
  parentVersion: number | null;
  contentHash: string;
  editState: 'draft' | 'reviewed' | 'approved' | 'published';
  timing: {
    startTime: number;
    endTime: number;
    inPoint: number;
    outPoint: number;
    duration: number;
  };
  transcript: {
    words: Array<{ id: string; word: string; start: number; end: number; confidence: number }>;
    stylePreset: string;
    position: 'bottom' | 'middle' | 'top';
  };
  hook: {
    sourceWindow: { start: number; end: number };
    headline: string;
    openingMode: string;
  };
  packaging: {
    suggestedTitles: string[];
    description: string;
    hashtags: string[];
  };
  createdAt: string;
  updatedAt: string;
}

export function createMockClipProject(overrides: Partial<MockClipProject> = {}): MockClipProject {
  const id = overrides.id ?? 'clip_proj_test_01';
  const startTime = overrides.timing?.startTime ?? 10.0;
  const endTime = overrides.timing?.endTime ?? 40.0;
  const duration = endTime - startTime;
  const now = new Date().toISOString();

  return {
    id,
    projectId: `proj_${id}`,
    jobId: overrides.jobId ?? 'job_parent_001',
    sourceMediaId: overrides.sourceMediaId ?? 'media_source_001',
    version: 1,
    parentVersion: null,
    contentHash: 'a1b2c3d4e5f67890',
    editState: 'draft',
    timing: {
      startTime,
      endTime,
      inPoint: 0,
      outPoint: duration,
      duration,
    },
    transcript: {
      words: [
        { id: 'w1', word: 'Welcome', start: 10.2, end: 10.7, confidence: 0.98 },
        { id: 'w2', word: 'to', start: 10.8, end: 10.9, confidence: 0.99 },
        { id: 'w3', word: 'the', start: 11.0, end: 11.1, confidence: 0.99 },
        { id: 'w4', word: 'Excerpt', start: 11.2, end: 11.8, confidence: 0.97 },
        { id: 'w5', word: 'enterprise', start: 12.0, end: 12.7, confidence: 0.96 },
        { id: 'w6', word: 'platform', start: 12.8, end: 13.4, confidence: 0.98 },
      ],
      stylePreset: 'submagic',
      position: 'bottom',
    },
    hook: {
      sourceWindow: { start: 10.2, end: 13.4 },
      headline: 'Welcome to Excerpt',
      openingMode: 'claim',
    },
    packaging: {
      suggestedTitles: ['How AI reframes video', 'Excerpt Enterprise Demo'],
      description: 'Lossless vertical clipping demonstration.',
      hashtags: ['#excerpt', '#ai', '#video'],
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export const FIXTURE_CLIP_PROJECT_V1 = createMockClipProject();

// ============================================================================
// 4. TALKNET MAR LIP MOTION FIXTURES
// ============================================================================

export interface TalkNetSpeakerFrame {
  timestampMs: number;
  faceTrackId: string;
  mar: number;       // Mouth Aspect Ratio (e.g. 0.05 closed, 0.35 open)
  faceArea: number;  // Normalized face area (0.0 to 1.0)
  conf: number;      // Detection confidence (0.0 to 1.0)
}

/**
 * Speaker A is actively speaking (MAR ~ 0.35), Speaker B is silently listening (MAR ~ 0.05).
 */
export const TALKNET_ACTIVE_SPEAKER_TIMELINE: TalkNetSpeakerFrame[] = [
  // Frame 0ms
  { timestampMs: 0, faceTrackId: 'speaker_a', mar: 0.32, faceArea: 0.15, conf: 0.95 },
  { timestampMs: 0, faceTrackId: 'speaker_b', mar: 0.05, faceArea: 0.14, conf: 0.93 },
  // Frame 100ms
  { timestampMs: 100, faceTrackId: 'speaker_a', mar: 0.38, faceArea: 0.15, conf: 0.96 },
  { timestampMs: 100, faceTrackId: 'speaker_b', mar: 0.04, faceArea: 0.14, conf: 0.92 },
  // Frame 200ms
  { timestampMs: 200, faceTrackId: 'speaker_a', mar: 0.35, faceArea: 0.15, conf: 0.97 },
  { timestampMs: 200, faceTrackId: 'speaker_b', mar: 0.06, faceArea: 0.14, conf: 0.94 },
  // Frame 300ms
  { timestampMs: 300, faceTrackId: 'speaker_a', mar: 0.29, faceArea: 0.15, conf: 0.95 },
  { timestampMs: 300, faceTrackId: 'speaker_b', mar: 0.05, faceArea: 0.14, conf: 0.91 },
];

/**
 * Both speakers actively speaking simultaneously (debate / cross-talk).
 */
export const TALKNET_CROSS_TALK_TIMELINE: TalkNetSpeakerFrame[] = [
  { timestampMs: 0, faceTrackId: 'speaker_a', mar: 0.34, faceArea: 0.15, conf: 0.95 },
  { timestampMs: 0, faceTrackId: 'speaker_b', mar: 0.31, faceArea: 0.14, conf: 0.94 },
  { timestampMs: 100, faceTrackId: 'speaker_a', mar: 0.36, faceArea: 0.15, conf: 0.96 },
  { timestampMs: 100, faceTrackId: 'speaker_b', mar: 0.33, faceArea: 0.14, conf: 0.95 },
  { timestampMs: 200, faceTrackId: 'speaker_a', mar: 0.30, faceArea: 0.15, conf: 0.94 },
  { timestampMs: 200, faceTrackId: 'speaker_b', mar: 0.29, faceArea: 0.14, conf: 0.93 },
];

/**
 * Silent listener frame where both have closed mouths.
 */
export const TALKNET_SILENT_LISTENER_TIMELINE: TalkNetSpeakerFrame[] = [
  { timestampMs: 0, faceTrackId: 'speaker_a', mar: 0.04, faceArea: 0.15, conf: 0.95 },
  { timestampMs: 0, faceTrackId: 'speaker_b', mar: 0.05, faceArea: 0.14, conf: 0.94 },
];

// ============================================================================
// 5. ITU-R BS.1770-4 LOUDNESS & PROSODIC FIXTURES
// ============================================================================

export interface AudioEnergyPoint {
  second: number;
  energy: number; // Normalized RMS or LKFS energy
}

/**
 * Loudness timeline with a clear prominent speech cluster spike between 12.0s and 16.0s.
 */
export const LOUDNESS_SPIKE_TIMELINE: AudioEnergyPoint[] = [
  { second: 0.0, energy: 0.10 },
  { second: 2.0, energy: 0.12 },
  { second: 4.0, energy: 0.11 },
  { second: 6.0, energy: 0.13 },
  { second: 8.0, energy: 0.10 },
  { second: 10.0, energy: 0.15 },
  // Energy burst
  { second: 12.0, energy: 0.88 },
  { second: 13.0, energy: 0.95 },
  { second: 14.0, energy: 0.92 },
  { second: 15.0, energy: 0.86 },
  { second: 16.0, energy: 0.79 },
  // Fall back to baseline
  { second: 18.0, energy: 0.15 },
  { second: 20.0, energy: 0.12 },
  { second: 22.0, energy: 0.11 },
  { second: 24.0, energy: 0.10 },
];

/**
 * Flat audio timeline without crests (tests fallback logic).
 */
export const LOUDNESS_FLAT_TIMELINE: AudioEnergyPoint[] = Array.from({ length: 20 }, (_, i) => ({
  second: i * 1.0,
  energy: 0.08,
}));

/**
 * Prosodic Acceleration Word Stream: Baseline speech (2 words/sec) followed by rapid tempo burst (6 words/sec).
 */
export const PROSODIC_WORD_STREAM = [
  // Baseline (1.0 - 5.0s, ~2 words/sec)
  { word: 'Let', start: 1.0, end: 1.3 },
  { word: 'us', start: 1.5, end: 1.8 },
  { word: 'discuss', start: 2.0, end: 2.4 },
  { word: 'the', start: 2.6, end: 2.8 },
  { word: 'standard', start: 3.0, end: 3.5 },
  { word: 'procedure', start: 3.8, end: 4.4 },
  // Excitement Tempo Burst (5.0 - 7.0s, 6 words in 2 seconds)
  { word: 'Wait', start: 5.0, end: 5.2 },
  { word: 'look', start: 5.3, end: 5.5 },
  { word: 'at', start: 5.6, end: 5.7 },
  { word: 'this', start: 5.8, end: 6.0 },
  { word: 'incredible', start: 6.1, end: 6.5 },
  { word: 'breakthrough', start: 6.6, end: 7.0 },
  // Return to normal
  { word: 'it', start: 7.5, end: 7.7 },
  { word: 'worked', start: 7.8, end: 8.2 },
];

// ============================================================================
// 6. CLASS 1 GEOMETRIC GATE FIXTURES
// ============================================================================

/**
 * Perfectly framed subject:
 * - Viewport: 1080x1920 (cropBox: { x: 420, y: 0, w: 1080, h: 1920 })
 * - Face: { x: 700, y: 250, w: 520, h: 560 }
 * - Headroom: faceTop (250) - cropTop (0) = 250px = 13.02% (>> 5% min headroom)
 * - Chin: faceBottom = 810px <= cropBottom (1920px)
 * - Subtitle: { x: 100, y: 1600, w: 880, h: 120 } (in safe zone >= 78% height, disjoint from face)
 */
export const FIXTURE_GEOMETRY_PERFECT: FrameGeometryInput = {
  timestampMs: 0,
  frameIndex: 0,
  cropBox: { x: 420, y: 0, w: 1080, h: 1920 },
  faceBoxes: [{ x: 700, y: 250, w: 520, h: 560 }],
  subtitleBoxes: [{ x: 100, y: 1600, w: 880, h: 120 }],
  viewport: { w: 1080, h: 1920 },
};

/**
 * Head Cutoff Violation:
 * - cropTop is 200, faceTop is 230 -> Headroom = 30px / 1920 = 1.56% (< 5% minimum requirement)
 */
export const FIXTURE_GEOMETRY_HEAD_CUTOFF: FrameGeometryInput = {
  timestampMs: 500,
  frameIndex: 1,
  cropBox: { x: 420, y: 200, w: 1080, h: 1920 },
  faceBoxes: [{ x: 700, y: 230, w: 520, h: 560 }],
  subtitleBoxes: [{ x: 100, y: 1600, w: 880, h: 120 }],
  viewport: { w: 1080, h: 1920 },
};

/**
 * Chin Cutoff Violation:
 * - cropTop is 100, cropBottom is 2020.
 * - faceTop is 1600, faceHeight is 500 -> chin (faceBottom) is 2100 > 2020 (exceeds viewport by 80px)
 */
export const FIXTURE_GEOMETRY_CHIN_CUTOFF: FrameGeometryInput = {
  timestampMs: 1000,
  frameIndex: 2,
  cropBox: { x: 420, y: 100, w: 1080, h: 1920 },
  faceBoxes: [{ x: 700, y: 1600, w: 520, h: 500 }],
  subtitleBoxes: [],
  viewport: { w: 1080, h: 1920 },
};

/**
 * Subtitle Collision Violation:
 * - Subtitle box overlaps the subject face directly.
 */
export const FIXTURE_GEOMETRY_SUBTITLE_COLLISION: FrameGeometryInput = {
  timestampMs: 1500,
  frameIndex: 3,
  cropBox: { x: 0, y: 0, w: 1080, h: 1920 },
  faceBoxes: [{ x: 200, y: 400, w: 600, h: 600 }],
  subtitleBoxes: [{ x: 250, y: 500, w: 500, h: 100 }], // overlaps face vertically and horizontally
  viewport: { w: 1080, h: 1920 },
};
