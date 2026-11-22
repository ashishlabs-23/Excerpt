# Enterprise Requirements & Architecture Specification (v3.0)
**Excerpt — AI Video Clipping & 9:16 Vertical Reframing Platform**
*Status: Approved Enterprise Architecture Standard*
*Last Updated: November 2026*

---

## 1. Executive Summary & System Target

### 1.1 Mission Statement
Excerpt transforms long-form audiovisual media into broadcast-grade, platform-native short-form clips (1080-1920 Vertical Mobile and 1920-1080 Landscape Desktop). The platform replaces brittle heuristics and unpolished prototype scripts with a deterministic calculation core, layered resilient backend services, and a modern, accessible web client.

### 1.2 Core Architectural Invariant Principles
1. **Mathematical Determinism & Zero-I/O Core (`@excerpt/clipping-core`)**:
   All boundary snapping, cinematic camera trajectory calculations, editorial scoring, and layout logic are pure mathematical functions with zero network, filesystem, or database I/O. Given the same inputs, the engine outputs bit-identical plans.
2. **Layered Resilient Backend (`apps/api`)**:
   Strict architectural tiering: `Controllers -> Services -> Repositories -> Workers`. Zero database queries in routes. All external API calls protected by circuit breakers and rate limiters. Subprocess invocations sanitized through `safeSpawnPython`.
3. **Broadcast-Grade Rendering Standard**:
   All vertical outputs enforce Full HD 1080p (`1080-1920`), visually lossless encoding (`-crf 17 -preset medium`), high-profile H.264 level 4.2, and broadcast audio compliance (EBU R128 / ITU-R BS.1770-4 at -14.0 LUFS with -1.0 dBTP ceiling).
4. **Zero-Truncation Boundary Guarantee**:
   Cuts never sever words, phonemes, or natural breath pauses. If an editorial candidate ends mid-word, the boundary snapper extends to the trailing clause boundary or silence cushion without exceeding duration limits.
5. **Rigorous Aspect Ratio Standardization**:
   Standardized exclusively on `1080-1920` (Vertical Mobile) and `1920-1080` (Landscape Desktop). All ambiguous labels (`9:16`, `16:9`, `1:1`, `4:5`) are eradicated across API contracts, database schemas, and user interfaces.

---

## 2. Functional Requirements

### FR-1: Content Ingestion & Source Normalization
- The system must accept user-supplied YouTube URLs, direct MP4/MOV URLs, or multipart file uploads.
- All incoming URLs must pass SSRF prevention, URL schema validation, and private IP blocklists.
- All uploaded files must be validated for MIME type (`video/mp4`, `video/quicktime`), magic bytes (`ftyp`), and maximum size (2GB).
- Source media is hashed (SHA-256) to enable content-addressed artifact deduplication and caching.

### FR-2: Audio Processing & Loudness Compliance (ITU-R BS.1770-4 / EBU R128)
- Audio tracks are extracted as 16kHz 16-bit mono PCM for Whisper transcription and 48kHz stereo WAV for rendering.
- Loudness normalization enforces an integrated loudness of -14.0 LUFS (±0.5 LUFS), a maximum momentary loudness of -1.0 dBTP (decibels True Peak), and an 80Hz highpass filter to eliminate sub-bass rumble.
- Every cut is bookended with 50ms cosine-ramped anti-pop audio fades.

### FR-3: Pure Boundary Snapping & Zero-Truncation Contract
- The `AcousticBoundarySnapper` takes raw candidate timestamps and word-level transcript tokens with microsecond timestamps.
- Start timestamps snap to the onset of the sentence or clause. Cuts mid-word are strictly prohibited.
- End timestamps snap to sentence termination punctuation or following acoustic silences (> 180ms duration).
- Breath cushions (120ms – 250ms) are dynamically applied to avoid unnatural cutoff of trailing reverberations.

### FR-4: AutoFlip Cinematic Kinematic Reframing Engine (CVPR 2020)
- The reframing engine implements Google AutoFlip principles:
  1. **Shot Boundary Detection**: Identifies scene transitions and cuts. Hard cuts trigger instantaneous camera repositioning (`CUT`), resetting tracking kinematics to prevent unnatural high-speed camera pans between unrelated scenes.
  2. **Face & Saliency Coverage**: Aggregates MediaPipe face detections, eye-line anchors, and lip motion activity. Active speakers are prioritized using mouth aspect ratio (MAR) lip motion weighting (`mar_activity * 3.5 > face_area * 0.5`).
  3. **Kinematic Smoothing via Cubic Spline**: Stationary scenes engage `HOLD` mode ($v = 0, a = 0$). Panning engages smooth cubic spline trajectories ($C^1/C^2$ continuity) bounded by `maxVelocityPxPerSec = 800` and maximum acceleration limits, ensuring zero visual jerk.

### FR-5: Conversational Multi-Speaker Ping-Pong AI Director
- Utilizing speaker diarization timelines:
  - **Monologue Mode**: When one speaker speaks continuously for $> 2.0s$, camera punches in on the active speaker with an eye-line headroom margin ($EYE\_LINE\_RATIO = 0.25$).
  - **Ping-Pong / Cross-Talk Mode**: When rapid speaker alternation (< 1.5s turn latency) or overlapping speech occurs, the director switches from single-speaker framing to `split_screen_stack` (framing Speaker A in the top viewport and Speaker B in the bottom viewport).
  - **Hysteresis Guard**: Enforces a minimum hold duration of 1.2s to prevent disorienting rapid camera oscillation.

### FR-6: PeakCut Multimodal Audio Saliency & Teaser Re-Sequencer
- Identifies peak emotional, acoustic, and narrative spikes by cross-correlating:
  - Prosodic acceleration (words per minute acceleration $> 30\%$ above speaker baseline).
  - Curiosity and hook semantic triggers.
  - ITU-R BS.1770-4 momentary loudness spikes.
- **Teaser Re-Sequencing**: Generates a high-impact hook teaser (2.0s – 3.5s punchy moment extracted from the candidate climax or highlight) and splices it at $t = 0$ as an editorial cold-open, followed by a smooth cross-fade into the narrative exposition.

### FR-7: High-Fidelity 1080p Broadcast Video Rendering
- Render command pipeline enforces:
  - Frame geometry: `1080x1920` (Vertical) or `1920x1080` (Landscape).
  - Codec: `libx264`, profile: `high`, level: `4.2`.
  - Rate Control: `-crf 17 -preset medium -maxrate 12M -bufsize 16M`.
  - Audio: AAC-LC 192kbps 48kHz stereo.
  - MP4 container with faststart (`+faststart`) moving the `moov` atom to the front for instantaneous HTML5 video playback.

### FR-8: Kinetic Word-by-Word Subtitle Engine
- Generates kinetic subtitles synchronized to word start/end timestamps.
- Active spoken word is highlighted in primary brand color with subtle scale emphasis.
- Safe zones enforce 120px bottom margin (preventing UI overlap from TikTok/Reels/Shorts buttons and captions) and 60px side margins.
- Maximum line length capped at 28 characters; maximum 2 lines per frame to maintain readability.

### FR-9: Resilient State Machine & Distributed Queue Architecture
- Jobs progress through strict database state transitions: `queued -> processing -> completed / failed`.
- Worker failures trigger internal retry mechanics (Option B), retaining the `processing` lock while recording granular `JobAttempt` telemetry (`startedAt`, `completedAt`, `errorCategory`, `durationMs`).
- Transient failures (HTTP 429, API rate limits) use jittered exponential backoff without bouncing jobs back to `queued`.

### FR-10: Automated Health & Playback Validation (10-Point Gate)
- Prior to marking a clip as `completed`, the system executes an automated 10-point playback health check:
  1. DB record exists and is locked.
  2. Storage file exists and is readable.
  3. Content-Type is valid (`video/mp4`).
  4. File size $> 500$ KB.
  5. Valid MP4 header `ftyp` box present.
  6. Valid `moov` atom present before `mdat` (faststart).
  7. HTTP 206 Partial Content byte-range streaming responds with status 206.
  8. FFprobe confirms video stream codecs, dimensions (`1080x1920` or `1920x1080`), and duration matching plan within 100ms.
  9. Audio stream present and valid.
  10. Signed streaming URL is reachable and playable.

---

## 3. Non-Functional Requirements & Performance SLAs

| Metric / Dimension | Target SLA | Hard Boundary | Mitigation / Fallback |
|---|---|---|---|
| **Transcription Latency** | $\le 15\text{s}$ for 10m video | $30\text{s}$ | Whisper API -> Local Faster-Whisper fallback |
| **Candidate Saliency Discovery** | $\le 250\text{ms}$ (pure CPU) | $1000\text{ms}$ | Algorithmic memoization in `@excerpt/clipping-core` |
| **Reframing Trajectory Generation** | $\le 100\text{ms}$ per 60s clip | $500\text{ms}$ | Linearized cubic spline calculation |
| **Render Speed Ratio** | $0.8\text{x}$ real-time (48s for 60s clip) | $1.5\text{x}$ real-time | FFmpeg multi-threaded filters + hardware accel |
| **Stream Time-to-First-Frame** | $\le 200\text{ms}$ | $500\text{ms}$ | `+faststart` moov atom at byte offset 0 + HTTP 206 |
| **API Availability** | $99.9\%$ uptime | $99.5\%$ | Circuit breakers + container auto-restart |
| **Database Drift & Ghost Files** | $0\%$ drift | $0.1\%$ | Daily `StorageIntegrityMonitor` + `ZombieSweeperService` |

---

## 4. Component & Data Architecture Specifications

```
+-----------------------------------------------------------------------------------------+
|                                    CLIENT LAYER                                         |
|                                     (apps/web)                                          |
|                                                                                         |
|  +--------------------+   +-----------------------+   +------------------------------+  |
|  | Modern Upload Zone |   | Video Player (1080p)  |   | Kinetic Subtitle Preview     |  |
|  +--------------------+   +-----------------------+   +------------------------------+  |
|  | State Management   |   | Type-safe API Client  |   | Aspect Ratio Switcher        |  |
|  | (Zustand / Hooks)  |   | (Fetch / Telemetry)   |   | (1080-1920 / 1920-1080)      |  |
|  +--------------------+   +-----------------------+   +------------------------------+  |
+--------------------------------------------+--------------------------------------------+
                                             | HTTP / Byte-range Streaming
                                             v
+-----------------------------------------------------------------------------------------+
|                                    BACKEND API                                          |
|                                     (apps/api)                                          |
|                                                                                         |
|  [CONTROLLERS]                                                                          |
|  VideoController, ClipController, SystemController, HealthController                     |
|                                            |                                            |
|  [SERVICES]                                                                             |
|  IngestionService, QueueService, AnalysisService, RenderService, CircuitBreaker          |
|                                            |                                            |
|  [REPOSITORIES]                                                                         |
|  JobRepository, ClipRepository, RenderJobRepository, StorageAuditRepository             |
|                                            |                                            |
|  [WORKERS]                                 |                                            |
|  videoWorker.ts (Analysis & Planning)     | renderWorker.ts (FFmpeg & Delivery)        |
+--------------------------------------------+--------------------------------------------+
                                             | Zero-I/O Pure Contracts
                                             v
+-----------------------------------------------------------------------------------------+
|                                  DETERMINISTIC CORE                                     |
|                              (@excerpt/clipping-core)                                   |
|                                                                                         |
|  +--------------------------------+  +-----------------------------------------------+  |
|  | CandidateGenerator             |  | AutoFlipKinematicEngine (CVPR 2020)           |  |
|  | - Saliency Discovery           |  | - Shot Boundary Detection                     |  |
|  | - Prosodic Acceleration        |  | - Cubic Spline Smooth Trajectory              |  |
|  | - Audio Energy Peak Fusion    |  | - Velocity & Acceleration Limits              |  |
|  +--------------------------------+  +-----------------------------------------------+  |
|  +--------------------------------+  +-----------------------------------------------+  |
|  | AcousticBoundarySnapper        |  | ConversationalPingPongDirector                |  |
|  | - Zero-Truncation Contract     |  | - Diarization Multi-Speaker Ping-Pong         |  |
|  | - Clause & Silence Snapping    |  | - Monologue Punch-In vs Split-Stack           |  |
|  +--------------------------------+  +-----------------------------------------------+  |
+-----------------------------------------------------------------------------------------+
```

### 4.1 State Machine Lifecycle
```
                 [Job Submitted]
                        |
                        v
                    (QUEUED)
                        |
              [Worker Acquires Lock]
                        |
                        v
                  (PROCESSING) <---------------+
                        |                      | (Option B: Internal Retry
              [Stage Execution]                |  with Jittered Backoff)
            /                   \              |
      [Success]             [Retryable Err]----+
          |                       |
          v                 [Max Retries Exceeded / Fatal]
     (COMPLETED)                  |
                                  v
                               (FAILED)
```

---

## 5. Structured Task Breakdown & Sprint Plan

### Sprint 1: Core Engine Mathematical Rigor & Pure Invariants
- [x] Adaptive threshold relaxation and acoustic peak fusion in `CandidateGenerator.ts`.
- [x] Zero-truncation acoustic boundary snapping in `AcousticBoundarySnapper.ts`.
- [x] AutoFlip Kinematic Smoothing Engine with cubic spline trajectory interpolation.
- [x] Conversational Diarization Director with ping-pong speaker alternation and split-screen stacking.
- [x] PeakCut Multimodal Audio Saliency & Teaser Hook Re-Sequencer.

### Sprint 2: Layered Backend & Circuit Breakers
- [x] Clean architectural decoupling: `controllers/`, `services/`, `repositories/`.
- [x] Sanitized external scratch path handling in `safeSpawnPython.ts`.
- [x] Circuit breaker implementation with error categorization and retryable classification.
- [x] 100% standardization on `1080-1920` and `1920-1080` across API parameter handlers.

### Sprint 3: Enterprise Web Experience & Aspect Ratio Standardization
- [x] Full removal of legacy ratio labels (`9:16`, `16:9`, `1:1`) in `apps/web`.
- [x] Type-safe API client standardization.
- [x] Responsive layout with error boundaries and telemetry hooks.

### Sprint 4: Comprehensive QA Test Matrix & Verification
- [x] Unit test suites for core invariants.
- [x] Kinematic spline smoothing verification.
- [x] Diarization ping-pong director tests.
- [x] Typecheck clean pass across monorepo workspaces.
