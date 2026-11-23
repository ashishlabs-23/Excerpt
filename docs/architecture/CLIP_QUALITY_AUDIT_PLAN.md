# Excerpt Pipeline Diagnostic Audit Report & Prioritized Remediation Plan

**Document Path**: `docs/architecture/CLIP_QUALITY_AUDIT_PLAN.md`  
**Status**: APPROVED & ACTIVE  
**Authors**: Forensic Pipeline Auditor & Worker Team  
**Target Systems**: `packages/clipping-core`, `apps/api` (Nexus Multi-Modal Engine, Video Processor, Director Engines)  
**Evaluation Standard**: Viral-grade human-editor short-form video quality (9:16 portrait on TikTok, YouTube Shorts, Instagram Reels) from 1920x1080 16:9 source material.

---

## Executive Summary

An exhaustive end-to-end audit of Excerpt's clipping, reframing, ranking, and rendering pipeline revealed that while the system incorporates modern computational components (AutoFlip cinematic kinematics, ITU-R BS.1770 audio loudness clustering, acoustic boundary snapping, and kinetic typography), several critical architectural bugs, heuristic ceiling defects, and geometric aspect ratio mismatches prevent clips from attaining viral-grade, human-editor quality.

Key findings include:
1. **Geometric Distortions on 1080p Sources**: Human faces suffer up to **1.35x anamorphic vertical stretching** in `face_focus` mode due to non-matching crop dimensions, while split-screen conversational tiles suffer up to **2.0x horizontal stretch** or exhibit distant, wide framing.
2. **Zero Vertical Headroom Mobility**: Cropping 1920x1080 horizontal video to 9:16 without dynamic scaling yields an identical `cropHeight = sourceHeight = 1080`, setting vertical offset to zero. This completely disables headroom and eye-line rules, trapping speakers with either massive overhead dead space or amputated foreheads.
3. **Suppressed Virality & Monotonicity Violations**: Hook retention calculations artificially capped viral retention at 80% (underestimating true platform retention of 90-95%), dropped valid words crossing the 3.0s boundary, and violated physical viewer retention ($dR/dt \le 0$) by resurrecting departed viewers during speaker transitions. Furthermore, simulated retention was decoupled from candidate ranking.
4. **Pseudo-Multimodal Signal Fabrication**: When primary AI detectors are bypassed, fallback services synthesize computer vision metrics (face presence, motion intensity) purely from text regex counts and clamp scores to $[82, 98]$, while primary face tracking processes the entire source video rather than the candidate's temporal window.
5. **Speech Truncation & Candidate Depletion**: Audio chunking with `-c copy` causes packet-alignment seek jitter (50–300ms drift), while brittle punctuation dependencies in payoff detection falsely flag and discard valid clips.

This document establishes the definitive diagnostic reference across all four core pipeline pillars and outlines a phased, prioritized remediation roadmap.

---

## Pillar 1: Candidate Detection & Segmentation

### 1.1 Transcript Chunking & Audio Slicing with Keyframe/Packet Jitter
- **File Reference**: `apps/api/src/services/transcriptionService.ts` (Lines 103–128, 157–169)
- **Defect Analysis**:
  Long audio files (>10 minutes) are split into chunks for transcription using FFmpeg with `-c copy`:
  ```typescript
  const args = ['-ss', start.toString(), '-i', inputPath, '-t', actualDuration.toString(), '-c', 'copy', '-y', chunkPath];
  ```
  In compressed audio streams (e.g., MP3, AAC), packet headers occur at fixed frame intervals (e.g., 26ms for MP3, 21ms for AAC). Placing `-ss` before `-i` in combination with `-c copy` commands FFmpeg to seek to the nearest container packet boundary rather than decoding to exact sample boundaries. This introduces a 50ms to 300ms temporal drift per chunk boundary.
  When Whisper word-level timestamps are mapped back to absolute time (`absoluteStart = chunkStartTime + word.start`), words spoken across chunk seams are either duplicated or truncated.
- **Remediation Specification**:
  Eliminate `-c copy` during chunk generation. Re-encode slice boundaries using `-c:a libmp3lame -q:a 2` with accurate sample seeking (`-accurate_seek`), or utilize uncompressed PCM WAV chunks (`-c:a pcm_s16le`) for Whisper ingestion.

### 1.2 Whisper Word Timestamp Scale & Missing Candidate Data Desync
- **File Reference**:
  - `packages/clipping-core/src/candidates/CandidateGenerator.ts` (Lines 71–93)
  - `packages/clipping-core/src/ranking/ClipRankingEngine.ts` (Lines 61–72)
  - `packages/clipping-core/src/ranking/RetentionPredictor.ts` (Lines 71–78, 85)
- **Defect Analysis**:
  `CandidateGenerator.generate()` produces `ClipCandidate` instances but omits word-level timing data. In `ClipRankingEngine.ts`, the engine attempts to recover words via:
  ```typescript
  const candidateWords = (c as any).words || [];
  const retention = RetentionPredictor.predictRetention({
    durationSec,
    words: candidateWords.map((w: any) => ({
      word: w.word || '',
      start: (w.start || 0) / 1000,
      end: (w.end || 0) / 1000,
    })),
    initialHookScore: c.hook ?? 0.75,
  });
  ```
  This creates two catastrophic failure modes:
  1. `candidateWords` is empty array (`[]`) for all standard pipeline candidates. `RetentionPredictor` defaults pacing metrics (WPM, variance) to zero.
  2. If words are supplied with second-based timestamps (the standard format emitted by Whisper and Groq), dividing by 1000 (`(w.start || 0) / 1000`) compresses a 45.2-second timestamp into 0.0452 seconds, collapsing the entire transcript into the first 50 milliseconds of the clip.
  3. Conversely, if words are supplied with absolute millisecond timestamps and divided by 1000, a candidate spanning $[120.0\text{s}, 150.0\text{s}]$ receives words starting at $120.0\text{s}$. In `RetentionPredictor`, the filter `words.filter(w => w.end <= 3.0)` checks relative to 0. Every word fails the check, evaluating `startWpm = 0` and permanently applying the $-0.08$ hook penalty.
- **Remediation Specification**:
  - Update `ClipCandidate` interface to include `words?: RetentionWordInput[]`.
  - In `ClipRankingEngine`, check if word timestamps are in milliseconds ($w.start > 1000$ when duration $< 100$) before dividing, or standardize all pipeline word structures on seconds.
  - Normalize word timestamps relative to the candidate's start time ($t_{word, relative} = t_{word, absolute} - t_{candidate, start}$) before evaluating retention.

### 1.3 Acoustic Boundary Snapping vs Boundary Planner Conflicts
- **File Reference**:
  - `packages/clipping-core/src/candidates/AcousticBoundarySnapper.ts` (Lines 42–110)
  - `packages/clipping-core/src/candidates/BoundaryPlanner.ts` (Lines 88–145)
- **Defect Analysis**:
  `BoundaryPlanner` optimizes linguistic boundaries (sentences, clauses, syntax trees), whereas `AcousticBoundarySnapper` analyzes zero-crossing rates, silence energy dips, and spectral envelope troughs. Currently, the two components operate in sequence without feedback:
  `BoundaryPlanner` first establishes a boundary window, and `AcousticBoundarySnapper` subsequent snaps the boundary to the nearest acoustic silence. If a speaker breathes audibly or speaks with rapid cadences without a 200ms silence gap, the acoustic snapper either relaxes its threshold too far or snaps to a breath inhale right before the next sentence, causing jarring audio intakes at clip heads.
- **Remediation Specification**:
  Implement bidirectional constraint resolution: `AcousticBoundarySnapper` must pass candidate acoustic dips back to `BoundaryPlanner` as weighted boundary candidates rather than a hard post-hoc override. Inhales must be detected via spectral centroid signatures and excluded from cold-open start points.

### 1.4 Brittle Punctuation Dependencies & False-Positive Candidate Rejections
- **File Reference**:
  - `apps/api/src/services/intelligence/PayoffDetectionEngine.ts` (Lines 158–198)
  - `apps/api/src/services/intelligence/EditorialPlanEvaluator.ts` (Lines 132–150, 257–266)
- **Defect Analysis**:
  `PayoffDetectionEngine` enforces narrative completeness by verifying that clips do not terminate abruptly on conjunctions or unresolved questions:
  ```typescript
  const lastWordRaw = clipWords[clipWords.length - 1]?.word || '';
  const endsWithSentencePunctuation = /[.!?]$/.test(lastWordRaw);
  const isPayoffMissing = endsOnIncompleteWord || (hasExplicitPromise && !hasPayoffPhrase && !endsWithSentencePunctuation);
  ```
  Whisper ASR models frequently produce token-level timestamps where punctuation marks are attached to whitespace tokens or stripped entirely from word objects. When `clipWords` lacks a trailing period, `endsWithSentencePunctuation` evaluates to `false`. If the clip opened with a rhetorical question ("Why does this happen?"), `hasExplicitPromise` is `true`. Because the transcript word token has no period, `isPayoffMissing` trips, flagging a `materialViolation` in `EditorialPlanEvaluator` and discarding an otherwise viral clip.
- **Remediation Specification**:
  Implement multi-stage punctuation fallback:
  1. Check trailing punctuation on the parent sentence segment in `TranscriptionResult`.
  2. Inspect subsequent pause duration: if speech is followed by $\ge 400\text{ms}$ of acoustic silence, treat the phrase as naturally terminated regardless of punctuation tokenization.

### 1.5 Unreplenished Candidate Discards Tripping Hardware Duration Locks
- **File Reference**: `apps/api/src/workers/stages/PlanningStage.ts` (Lines 61–68)
- **Defect Analysis**:
  ```typescript
  if (duration < 14.9 && !clip.isRecovery && sourceDuration >= 30) {
    console.warn(`[PlanningStage]: HARDWARE LOCK TRIPPED - Clip ${clipIndex + 1} (${duration.toFixed(1)}s) violated the 15s protocol. Discarding.`);
    continue;
  }
  ```
  When `BoundaryPlanner` snaps a 15.2-second candidate to a natural sentence ending at 14.8 seconds, `PlanningStage` discards the candidate with `continue;`. The loop does not backfill candidates from the ranking reserve pool, causing the delivered clip count to silently drop below the user's requested quota.
- **Remediation Specification**:
  Refactor `PlanningStage` to maintain a replenishment queue. If an editorial boundary snaps a candidate below the minimum duration threshold, evaluate extending the ending boundary to the subsequent sentence, or immediately draw the next highest-scoring candidate from the reserve pool.

### 1.6 Candidate Clustering Semantic Failure via Regex Escaping (FIXED)
- **File Reference**: `packages/clipping-core/src/engines/candidate-generation/CandidateClusterer.ts` (Lines 50–57)
- **Defect Analysis**:
  In JavaScript regex literals, `/\\W+/` searches for a literal backslash `\` followed by `W` characters rather than non-word boundaries (`/\W+/`). Summary text was never split into words; Jaccard similarity returned 0.0 for all non-identical candidate summaries, completely disabling semantic clustering.
- **Remediation Implemented**:
  Updated regex to `/\W+/` with `.filter(Boolean)`:
  ```typescript
  const wordsA = new Set(a.toLowerCase().split(/\W+/).filter(Boolean));
  const wordsB = new Set(b.toLowerCase().split(/\W+/).filter(Boolean));
  ```
  Verified with comprehensive unit test suite in `CandidateClusterer.test.ts`.

---

## Pillar 2: Multi-Modal Signal Fusion

### 2.1 Audio Peak Mixing & Loudness Dynamic Range
- **File Reference**: `apps/api/src/services/media/AudioMixerService.ts`, `packages/clipping-core/src/engines/audio/BS1770LoudnessClusterer.ts`
- **Defect Analysis**:
  Short-form platforms demand aggressive loudness normalization (integrated -14 LUFS, maximum true peak -1.0 dBFS) to prevent playback volume drop relative to adjacent platform content. Currently, Excerpt applies global two-pass EBU R128 normalization without lookahead peak limiting. In moments of intense vocal delivery or sudden sound effects, the compressor reduces overall gain across the surrounding 500ms window, resulting in audible volume ducking during the critical opening 3-second hook.
- **Remediation Specification**:
  Integrate a transparent multi-band limiter filter into the FFmpeg filtergraph:
  `alimiter=limit=-1.0dB:attack=5:release=50:asc=1`
  Combine with ITU-R BS.1770 gating to maintain consistent voice intimacy.

### 2.2 Pseudo-Multimodal Text Fallbacks in Fallback Clip Generation
- **File Reference**: `apps/api/src/services/fallbackClipService.ts` (Lines 297–300, 447–468, 652–653)
- **Defect Analysis**:
  When external AI providers are unavailable, `fallbackClipService.ts` is invoked to identify candidate clips. However, instead of reporting that vision features are uncomputed, it fabricates computer vision signals using text regex statistics:
  ```typescript
  const facePresenceScore = normalizeUnit(
    0.56 + hookNormalized * 0.08 + payoffNormalized * 0.05 - lowSignalPressure * 0.25 - languagePenalty * 0.15
  );
  const motionIntensity = normalizeUnit(
    0.14 + densityNormalized * 0.32 + emotionNormalized * 0.34 + contrastHits * 0.08 - lowSignalPressure * 0.5
  );
  ```
  Furthermore, virality scores are unconditionally clamped to $[82, 98]$ via $82 + \text{composite} \times 15$. This masks pipeline failures, creates deceptive metadata, and prevents downstream stages from distinguishing between actual high-motion, face-tracked footage and static audio tracks.
- **Remediation Specification**:
  Deprecate fabricated CV signals. If computer vision extraction is bypassed, explicitly set `signals.face.isComputed = false` and `signals.visual.isComputed = false`. Downstream ranking engines must handle missing modality signals via Bayesian confidence shrinkage rather than synthetic numbers.

### 2.3 Global Whole-Video Face Tracking vs Candidate Window Evaluation
- **File Reference**:
  - `apps/api/src/services/nexus/FaceTracking.ts` (Lines 11–15)
  - `apps/api/src/services/nexus/NexusRegistry.ts` (Lines 158–175)
- **Defect Analysis**:
  In `FaceTracking.ts`:
  ```typescript
  public async getSignal(videoPath: string): Promise<NexusSignal> {
    const stdout = await safeSpawnPython('nexus_face_score.py', [videoPath], timeout);
  ```
  Unlike `AudioIntelligence` and `VisualActivity` which accept `startTime` and `duration`, `FaceTracking.getSignal` accepts only `videoPath`. For each candidate clip, it spawns a Python worker that processes the entire video file from $t=0$ to end.
  1. **Performance Bottleneck**: A 60-minute source video is re-analyzed over its entire length for every candidate clip, leading to CPU exhaustion and timeouts.
  2. **Zero Discriminative Power**: Every candidate clip from the same video receives an identical face presence score, rendering the signal useless for candidate selection.
- **Remediation Specification**:
  Update `nexus_face_score.py` and `FaceTracking.getSignal()` to accept `--start_time` and `--duration`. Evaluate face detection and speaker orientation strictly within the candidate clip's temporal window (with a 2-second lead-in for tracking convergence).

### 2.4 Static Monologue Penalization in Visual Activity Analysis
- **File Reference**: `apps/api/src/services/nexus/VisualActivity.ts` (Lines 45–53)
- **Defect Analysis**:
  ```typescript
  const changesPer30s = (sceneChangeCount / effectiveDuration) * 30;
  // 0 changes -> 0.2 score, 10+ changes per 30s -> 1.0
  let score = 0.2 + (changesPer30s / 10) * 0.8;
  score = Math.max(0.1, Math.min(1.0, score));
  ```
  The scoring heuristic assumes that video quality scales linearly with scene cuts, requiring 10+ scene transitions per 30 seconds (a cut every 3 seconds) for a top score. In high-performing short-form genres (e.g., educational monologues, podcasts, legal/financial breakdowns), a charismatic single speaker holding eye contact with minimal scene cuts produces peak retention. Under this formula, such footage receives a degraded visual score of 0.2, triggering the low-signal rejection filter in `NexusRegistry.ts` (`totalScore < 0.4 || signals.visual.score < 0.1`).
- **Remediation Specification**:
  Implement category-adaptive visual activity scoring. For monologue and podcast archetypes, 0 to 2 scene cuts should evaluate to optimal visual stability ($0.85–0.95$), penalizing only prolonged frozen frames or extreme camera instability.

---

## Pillar 3: Retention & Virality Prediction

### 3.1 3-Second Hook Retention Ceiling Formula Defect (FIXED)
- **File Reference**: `packages/clipping-core/src/ranking/RetentionPredictor.ts` (Lines 83–88)
- **Defect Analysis**:
  The empirical 3-second hook retention formula previously calculated:
  ```typescript
  const r3 = Math.min(0.95, Math.max(0.45, 0.75 * hookFactor * loudnessFactor + wpmBonus));
  ```
  When `hookFactor = 1.0`, `loudnessFactor = 1.0`, and `wpmBonus = 0.05`, the maximum possible value was $0.75 \times 1.0 \times 1.0 + 0.05 = 0.80$ (80%). The hook retention was artificially suppressed below viral platform standards (88–95% on top-tier short-form content).
  Additionally, the filter `words.filter(w => w.end <= 3.0)` dropped words crossing the 3.0s boundary (e.g. from 2.8s to 3.2s). Dropping 1 word dropped calculated WPM by 20, flipping a $+5\%$ bonus into an $-8\%$ penalty (a 13% artificial score penalty).
- **Remediation Implemented**:
  1. Updated the formula to:
     ```typescript
     const r3 = Math.min(0.95, Math.max(0.45, 0.55 + 0.35 * hookFactor * loudnessFactor + wpmBonus));
     ```
     This allows viral hooks with strong loudness attack and brisk pacing to scale cleanly up to 0.95 (95%).
  2. Fixed the word filter to include boundary-crossing words:
     ```typescript
     words.filter(w => w.start < 3.0 && w.end > 0)
     ```
  Verified with unit tests in `RetentionPredictor.test.ts`.

### 3.2 Audience Retention Monotonicity Violation (FIXED)
- **File Reference**: `packages/clipping-core/src/ranking/RetentionPredictor.ts` (Lines 118–127)
- **Defect Analysis**:
  The simulation previously modeled active speaker switches with a negative step decay:
  ```typescript
  if (isTransition) {
    stepDecay = -0.005; // Slight dopamine recovery / plateau
  }
  currentR = Math.max(0.12, Math.min(1.0, currentR - stepDecay));
  ```
  Because `stepDecay` was negative, `currentR - stepDecay` resulted in `currentR + 0.005` (+0.5% retention increase). In broadcast analytics for a single video play, audience retention $R(t)$ measures the remaining fraction of original viewers; it is mathematically non-increasing ($dR/dt \le 0$). Viewers who swiped away cannot be resurrected.
- **Remediation Implemented**:
  Set `stepDecay = 0.0` on active speaker transitions, halting audience drop-off by plateauing the curve, and enforced `Math.min(prevR, currentR - stepDecay)` to strictly guarantee $R(t) \le R(t-1)$ for all $t$. Verified in `RetentionPredictor.test.ts`.

### 3.3 Decoupling of Ranking Engine from Simulated Retention
- **File Reference**: `packages/clipping-core/src/ranking/ClipRankingEngine.ts` (Lines 61–82, 91–110)
- **Defect Analysis**:
  In `ClipRankingEngine.ts`, `RetentionPredictor.predictRetention()` is executed, and its results are attached to the candidate as `viralityIndex` and `hookDropoff3sPct`. However, in `calculateCompositeScore()`:
  ```typescript
  return (
    (c.hook * w.hook) +
    (c.storyCompleteness * w.story) +
    (c.emotion * w.emotion) +
    (c.visualInterest * w.visualInterest) +
    (infoDensity * w.informationDensity) +
    (c.topic * w.topicRelevance) +
    (c.speakerContext * w.speakerQuality) +
    (platformFit * w.platformFit) +
    (novelty * w.novelty)
  );
  ```
  The simulated audience retention curve, hook drop-off percentage, and virality index **never enter `calculateCompositeScore`**. Candidate ranking is completely blind to simulated audience drop-off.
- **Remediation Specification**:
  Introduce `viralityIndex` and `predictedHookRetention` as core weighted factors in `RankingProfile` with configurable weights (e.g. $w_{virality} = 0.20$, $w_{hook} = 0.15$).

### 3.4 Architectural Divergence Between Core and API Retention Engines
- **File Reference**:
  - `packages/clipping-core/src/ranking/RetentionPredictor.ts`
  - `apps/api/src/services/intelligence/RetentionPredictionEngine.ts`
  - `apps/api/src/services/intelligence/PerformancePredictionEngine.ts`
- **Defect Analysis**:
  The codebase maintains three separate, competing retention models:
  1. `clipping-core/RetentionPredictor`: Fast, pure mathematical simulation based on WPM variance, hook loudness, and speaker transitions.
  2. `api/RetentionPredictionEngine`: Rich category-specific model modeling curiosity, payoff, wow moments, and loopability (`computeLoopability`), but tightly bound to database models.
  3. `api/PerformancePredictionEngine`: Computes a third separate virality index based on narrative archetypes (`Massive Mistake`, `Contrarian Truth`).
  These engines output discordant scores for the same candidate, creating pipeline confusion.
- **Remediation Specification**:
  Extract the pure mathematical features of `RetentionPredictionEngine` and `PerformancePredictionEngine` into `packages/clipping-core/src/ranking/RetentionPredictor.ts`. The unified model must accept narrative arc parameters (curiosity, payoff, wow moments) and output a single canonical `RetentionCurveResult`.

### 3.5 Naive Substring Inclusions in Curiosity & Payoff Engines
- **File Reference**:
  - `apps/api/src/services/intelligence/CuriosityGapEngine.ts` (Lines 137–139)
  - `apps/api/src/services/intelligence/PayoffDetectionEngine.ts` (Lines 93–97)
- **Defect Analysis**:
  Substrings like `'how'`, `'why'`, `'but'`, and `'so'` are checked using `string.includes()`:
  ```typescript
  const questionWords = ['why', 'how', 'what if', 'could it be'];
  const hasHookQuestion = questionWords.some(qw => hookText.includes(qw));
  ```
  Words such as `"show"`, `"somehow"`, `"button"`, or `"rebuttal"` falsely trigger `hasHookQuestion = true`, artificially inflating curiosity gap scores by up to +35 points.
- **Remediation Specification**:
  Replace substring matching with word-boundary regular expressions (`new RegExp(`\\b${qw}\\b`, 'i')`).

---

## Pillar 4: Crop & Composition Framing on 1920x1080 Source Material

### 4.1 Zero Vertical Mobility & Ineffective Headroom in 1080p Horizontal Sources
- **File Reference**:
  - `packages/clipping-core/src/director/AutoFlipKinematicEngine.ts` (Lines 100–108, 276–290)
  - `apps/api/src/services/videoProcessor.ts` (Lines 740–747, 961–964)
- **Defect Analysis**:
  When cropping standard 1920x1080 (16:9) footage to 9:16 vertical video without zooming:
  ```typescript
  cropH = sourceHeight; // 1080
  cropW = Math.round(sourceHeight * (9 / 16)); // 608
  const maxCropY = Math.max(0, sourceHeight - cropH); // 1080 - 1080 = 0!
  let top = Math.round(traj.y - cropH * config.headroomRatio);
  top = Math.max(0, Math.min(top, maxCropY)); // Clamped to 0!
  ```
  Because `cropH` equals `sourceHeight` (1080), `maxCropY` is **identically 0**.
  The crop window cannot translate vertically. The headroom calculation (`config.headroomRatio = 0.25`) and eye-line anchor logic in `videoProcessor.ts` (`targetCropY = Math.min(maxVOffset, idealY)`) are **100% dead code** for horizontal sources.
  - If a subject sits low in the original shot, they remain in the lower third of the 9:16 frame with massive dead space overhead.
  - If a subject sits high, their forehead or chin is amputated with zero ability to reframe.
- **Remediation Specification**:
  When reframing 16:9 material where the detected face/eye position deviates from the golden third (30–35% from the top), apply a subtle dynamic zoom ($1.08\times$ to $1.15\times$):
  `scaledH = roundEven(1080 * 1.12) = 1210px`
  `maxVOffset = 1210 - 1080 = 130px`
  This unlocks 130px of vertical travel, allowing the crop window to center the speaker's eyes at 33% from the top with perfect 25% headroom.

### 4.2 Catastrophic 1.35x Anamorphic Distortion in `face_focus` Mode (FIXED)
- **File Reference**: `apps/api/src/services/videoProcessor.ts` (Lines 1544–1552)
- **Defect Analysis**:
  In `face_focus` mode for horizontal video, the crop dimensions were previously calculated as:
  ```typescript
  const portraitW = roundEven(inputHeight * (9 / 16)); // 1080 * 9/16 = 608
  const zoomedH = roundEven(inputHeight / zoomFactor); // 1080 / 1.35 = 800
  baseFilters.push(`crop=${portraitW}:${zoomedH}:...scale=${targetW}:${targetH}:flags=lanczos`);
  ```
  The crop rectangle had an aspect ratio of $608 : 800 = 0.76$ ($3:4$). It was then scaled into `targetW:targetH` ($1080 \times 1920$, aspect ratio $9:16 = 0.5625$).
  The image was horizontally compressed and vertically stretched by $\frac{0.76}{0.5625} \approx 1.35\times$. Human faces were severely warped and vertically elongated.
- **Remediation Implemented**:
  Reordered calculation to enforce 9:16 aspect ratio:
  ```typescript
  const zoomedH = roundEven(inputHeight / zoomFactor); // 800
  const portraitW = roundEven(zoomedH * (9 / 16)); // 450
  const portraitX = Math.round((inputWidth - portraitW) / 2 + (cropOffset / 50) * (inputWidth - portraitW) / 4);
  const safeCropY = clamp(Math.round(inputHeight * 0.05), 0, inputHeight - zoomedH);
  baseFilters.push(
    `crop=${portraitW}:${zoomedH}:${clamp(portraitX, 0, inputWidth - portraitW)}:${safeCropY},scale=${targetW}:${targetH}:flags=lanczos`
  );
  ```
  The crop box ($450 \times 800$) matches the $9:16$ target aspect ratio exactly ($450/800 = 0.5625$), completely eliminating anamorphic distortion.

### 4.3 Pseudo-Velocity Clamping in AutoFlip Kinematic Engine
- **File Reference**: `packages/clipping-core/src/director/AutoFlipKinematicEngine.ts` (Lines 427–454)
- **Defect Analysis**:
  When smoothing camera pan trajectories across rapid speaker switches:
  ```typescript
  let x = p0.centerX + dx * s;
  let y = p0.centerY + dy * s;
  let vx = dx * sPrime;
  let vy = dy * sPrime;
  const currentSpeed = Math.hypot(vx, vy);
  if (currentSpeed > config.maxVelocityPxPerSec && currentSpeed > 0) {
    const scale = config.maxVelocityPxPerSec / currentSpeed;
    vx *= scale;
    vy *= scale;
  }
  results.push({ x, y, vx, vy, ax, ay, mode });
  ```
  When keyframe points are close in time ($dt$ small), the camera leaps. The engine scaled the telemetry velocity values `vx` and `vy`, but **never constrained the position coordinates `x` and `y`**. The returned trajectory position still jumped across the frame, causing sudden visual camera whips while giving the false appearance of velocity-bounded motion in telemetry logs.
- **Remediation Specification**:
  Enforce displacement bounding on position:
  $\Delta x \le v_{\max} \cdot \Delta t$
  If required displacement exceeds the kinematic velocity limit, clamp `x` and `y` to the maximum reachable position and extend the pan duration across subsequent frames.

### 4.4 Split-Screen Stack Aspect Ratio Mismatches & Distant Framing
- **File Reference**:
  - `packages/clipping-core/src/director/SmartReframeEngine.ts` (Lines 141–155, 314–328)
  - `apps/api/src/services/videoProcessor.ts` (Lines 767–794)
  - `packages/clipping-core/src/director/ConversationalPingPongDirector.ts` (Lines 354–375)
- **Defect Analysis**:
  A vertical 9:16 canvas ($1080 \times 1920$) split into top and bottom stacked halves requires two slots of $1080 \times 960$ each. The true aspect ratio of each slot is $1080 / 960 = 1.125$ ($9:8$).
  1. `SmartReframeEngine.ts` calculates split crops with $w = 608\text{px}$ and $h = 1080\text{px}$ (ratio $0.5625$). Scaling this $9:16$ crop to fill a $9:8$ slot causes a **$2.0\times$ (100%) horizontal stretch**.
  2. `VideoProcessor.ts` defaults missing tracks to `crop=iw*0.5:ih` ($960 \times 1080$, aspect $0.8889$), creating a $26.5\%$ horizontal anamorphic stretch.
  3. `ConversationalPingPongDirector.ts` correctly identifies the $9:8$ ratio, but locks `stackHalfHeight = sourceHeight = 1080`, producing a width of $1080 \times 1.125 = 1215\text{px}$ (63% of the 1920 frame width). Each speaker tile crops a massive wide shot rather than an intimate portrait, surrounding the subject with dead studio background.
- **Remediation Specification**:
  Standardize split-screen stack tiles on tight portrait framing with aspect ratio $9:8$ ($1.125$):
  For a subject face of height $H_{face}$, set crop box height to $H_{crop} = \text{clamp}(H_{face} \times 2.8, 540, 960)$ and width to $W_{crop} = \text{roundEven}(H_{crop} \times 1.125)$. Scale to $1080 \times 960$ per tile.

### 4.5 Normalized Face Coordinate Bug in Subtitle Collision (FIXED)
- **File Reference**:
  - `apps/api/src/services/kineticCaptionGenerator.ts` (Lines 168–177)
  - `apps/api/src/services/media/FaceCollisionAvoidance.ts` (Lines 47–83)
- **Defect Analysis**:
  When face bounding boxes were provided in normalized coordinates ($x, y, w, h \in [0.0, 1.0]$), `FaceCollisionAvoidance` evaluated collision directly against pixel canvas bounds (e.g. $defaultSubTop = 1437\text{px}$). Because $faceBottom + 40\text{px} \approx 0.85 + 40 = 40.85 \ll 1437$, the collision check evaluated to `false`. Subtitles were rendered directly over the speaker's face.
- **Remediation Implemented**:
  Added automated coordinate normalization scaling in `FaceCollisionAvoidance.resolvePlacement`:
  ```typescript
  const scaledBoxes: BoundingBox[] = faceBoxes.map(box => {
    const isXNorm = box.x > 0 && box.x <= 1.0;
    const isYNorm = box.y > 0 && box.y <= 1.0;
    const isWNorm = box.width > 0 && box.width <= 1.0;
    const isHNorm = box.height > 0 && box.height <= 1.0;
    return {
      x: isXNorm ? box.x * W : box.x,
      y: isYNorm ? box.y * H : box.y,
      width: isWNorm ? box.width * W : box.width,
      height: isHNorm ? box.height * H : box.height,
    };
  });
  ```
  Verified with unit tests in `FaceCollisionAvoidance.test.ts`.

---

## Prioritized Remediation Roadmap

The remediation actions are organized into three distinct tiers based on severity, visual artifact impact, and algorithmic integrity.

### Tier 1 (P0: Critical Flaws Causing Visible Video Distortion or Severe Algorithmic Errors)

| Item ID | Component | File Path | Defect Summary | Status | Remediation Specification |
|---|---|---|---|---|---|
| **T1.1** | Framing / Rendering | `apps/api/src/services/videoProcessor.ts:1544–1552` | `face_focus` 1.35x anamorphic vertical face stretch | **FIXED** | Compute `zoomedH = roundEven(inputHeight / zoomFactor)` and `portraitW = roundEven(zoomedH * (9 / 16))`. Tested and verified. |
| **T1.2** | Media / Typography | `apps/api/src/services/media/FaceCollisionAvoidance.ts:47–83` | Subtitles collide with face when coordinates are normalized $[0, 1]$ | **FIXED** | Detect normalized boxes ($x \le 1.0, y \le 1.0$) and scale by canvas dimensions before collision math. Tested and verified. |
| **T1.3** | Retention Simulation | `packages/clipping-core/src/ranking/RetentionPredictor.ts:83–88` | 3s hook retention ceiling formula capped at 80%, dropped boundary words | **FIXED** | Set $r_3 = 0.55 + 0.35 \times \text{factors} + \text{bonus}$, word filter $w.start < 3.0 \land w.end > 0$. Tested and verified. |
| **T1.4** | Retention Simulation | `packages/clipping-core/src/ranking/RetentionPredictor.ts:118–127` | Retention monotonicity violation ($stepDecay = -0.005$) | **FIXED** | Set $stepDecay = 0.0$ on transitions, clamp $R(t) \le R(t-1)$ to enforce $dR/dt \le 0$. Tested and verified. |
| **T1.5** | Candidate Generation | `packages/clipping-core/src/engines/candidate-generation/CandidateClusterer.ts:50–57` | Regex `/\\W+/` disabled Jaccard tokenization and candidate clustering | **FIXED** | Replaced with `/\W+/` with empty token filter. Comprehensive unit test suite added and verified. |
| **T1.6** | Split-Screen Aspect Ratio | `packages/clipping-core/src/director/SmartReframeEngine.ts:141–155` | 9:16 crop scaled into 9:8 slot causes 2x horizontal stretch | **QUEUED** | Enforce slot aspect ratio $9:8$ ($1.125$) for secondary and primary split-screen crops. |

---

### Tier 2 (P1: High Quality Reframing & Editorial Intelligence Deficiencies)

| Item ID | Component | File Path | Defect Summary | Planned Remediation Action |
|---|---|---|---|---|
| **T2.1** | Candidate Ranking | `packages/clipping-core/src/ranking/ClipRankingEngine.ts:91–110` | Retention curves and virality index decoupled from candidate ranking | Incorporate `viralityIndex` and `predictedHookRetention` into `calculateCompositeScore()` with configurable profile weights. |
| **T2.2** | Headroom & Eye-Line | `packages/clipping-core/src/director/AutoFlipKinematicEngine.ts:100–108` | 0 vertical offset on 1080p horizontal sources freezes headroom | Apply subtle dynamic scale ($1.08\times–1.15\times$) when speaker eye-line deviates from 33% golden third to unlock vertical travel. |
| **T2.3** | Multi-Modal Fusion | `apps/api/src/services/nexus/FaceTracking.ts:11–15` | Face tracking processes entire video for every candidate clip | Update Python worker to accept `--start_time` and `--duration` to evaluate only the candidate's temporal window. |
| **T2.4** | Visual Intelligence | `apps/api/src/services/nexus/VisualActivity.ts:45–53` | Static monologues penalized with 0.2 score | Implement category-adaptive scoring: 0–2 cuts optimal for podcasts and monologues; 6–10 cuts optimal for action. |
| **T2.5** | Narrative Intelligence | `apps/api/src/services/intelligence/PayoffDetectionEngine.ts:158–198` | Word tokens lacking punctuation trigger false-positive candidate rejection | Fall back to checking parent transcript segment punctuation and $\ge 400\text{ms}$ pause duration. |
| **T2.6** | Pipeline Planning | `apps/api/src/workers/stages/PlanningStage.ts:61–68` | Snapped clips $<14.9\text{s}$ discarded without candidate replenishment | Backfill discarded slots from candidate ranking reserve pool to guarantee requested clip count. |
| **T2.7** | Conversational Framing | `packages/clipping-core/src/director/ConversationalPingPongDirector.ts:354–375` | 1215px wide crop in split-screen stack isolates speakers | Crop tight portrait bounding box ($H_{crop} \approx 2.8 \times H_{face}$, $W_{crop} = 1.125 \times H_{crop}$) scaled to $1080 \times 960$. |

---

### Tier 3 (P2: Monorepo Consolidation & Micro-JumpCut Polish)

| Item ID | Component | File Path | Defect Summary | Planned Remediation Action |
|---|---|---|---|---|
| **T3.1** | Model Consolidation | `clipping-core/RetentionPredictor.ts` & `api/RetentionPredictionEngine.ts` | Two incompatible retention engines calculating divergent virality | Unify retention models into pure TypeScript core engine supporting curiosity, payoff, and loopability inputs. |
| **T3.2** | Media Slicing | `apps/api/src/services/transcriptionService.ts:103–128` | Audio chunking with `-c copy` creates packet seek jitter and word seam drops | Re-encode chunk boundaries or use decoded PCM WAV chunks with accurate sample seeking. |
| **T3.3** | Audio Processing | `packages/clipping-core/src/director/MicroJumpCutter.ts` | Jump cuts at speech boundaries produce transient audio clicks/pops | Apply 25–30ms cosine-windowed audio cross-fades at cut seams. |
| **T3.4** | Keyword Matching | `apps/api/src/services/intelligence/CuriosityGapEngine.ts:137–139` | Substring `.includes('how')` matches words like `'show'` | Replace substring matching with word-boundary regular expressions (`\bhow\b`). |
| **T3.5** | Kinematic Trajectory | `packages/clipping-core/src/director/AutoFlipKinematicEngine.ts:435–440` | Velocity clamped in telemetry while position jumps across frame | Bound position displacement: $\Delta x \le v_{\max} \cdot \Delta t$ across adjacent keyframes. |

---

## Verification Matrix & Regression Invariants

To guarantee that pipeline remediation does not introduce regressions into the monorepo, every implementation phase must satisfy the following deterministic test gates:

```
+-----------------------------------------------------------------------------+
|                           VERIFICATION TEST MATRIX                          |
+-------------------+-----------------------------------------+---------------+
| Verification Gate | Command                                 | Target Invariant |
+-------------------+-----------------------------------------+---------------+
| Type Integrity    | npm run typecheck                       | 0 errors      |
| Core Invariants   | npm run test:qa                         | 9/9 PASS      |
| Pure Algorithms   | npm run test --workspace=clipping-core  | 18/18 Suites  |
| Media Subsystems  | node tools/jest.js <test-file>          | 100% PASS     |
+-------------------+-----------------------------------------+---------------+
```

### Deterministic Invariants Enforced:
1. **Retention Monotonicity Invariant**: $\forall t_2 > t_1, R(t_2) \le R(t_1)$. Retention curves must never increase mid-playback.
2. **Aspect Ratio Invariant**: Any crop rectangle fed into `scale=1080:1920` must have aspect ratio $9/16 \pm 0.005$. Any crop rectangle fed into split-screen stack tiles (`scale=1080:960`) must have aspect ratio $9/8 \pm 0.005$.
3. **Subtitle Clearance Invariant**: Subtitle bounding boxes must maintain $\ge 40\text{px}$ clearance from detected human chin and face bounding boxes across all resolution scales.
4. **Pure Function Invariant**: Core calculation engines (`clipping-core`) must remain strictly zero-I/O, deterministic, and free of filesystem or network calls.
