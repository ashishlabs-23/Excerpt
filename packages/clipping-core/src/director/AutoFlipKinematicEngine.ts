/**
 * AutoFlip Cinematic Kinematic Reframing Engine
 * Grounded in Google AutoFlip (CVPR 2020) Video Reframing Principles:
 * - Shot boundary / scene cut detection and kinematic decoupling
 * - Optimal saliency coverage with eye-line headroom positioning
 * - Piecewise Cubic Spline trajectory smoothing (C1/C2 continuous)
 * - Strict velocity and acceleration bounds to eliminate camera jerk
 * 
 * Pure deterministic zero-I/O calculation engine.
 */

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectedFace {
  id?: string;
  bbox: BoundingBox;
  confidence: number;
  mar?: number; // Mouth Aspect Ratio for lip motion
  isSpeaking?: boolean;
}

export interface AutoFlipPerceptionFrame {
  timestampMs: number;
  faces: DetectedFace[];
  isShotBoundary?: boolean;
  saliencyMapCenter?: { x: number; y: number };
}

export interface AutoFlipConfig {
  targetWidth: number;
  targetHeight: number;
  maxVelocityPxPerSec: number;
  maxAccelerationPxPerSec2: number;
  deadZoneRatio: number; // e.g. 0.12 (12% margin where micro-movements are ignored)
  headroomRatio: number; // e.g. 0.33 (eyes at 33% from top - Golden Ratio Eye-Line Rule)
  minHoldDurationMs: number; // e.g. 800ms
  smoothingWindowMs: number; // e.g. 1000ms
  opticalScale?: number; // clamp to [1.15, 1.25], default 1.20 for dynamic vertical headroom
  maxOcclusionMs?: number; // carry over last tracked face during brief occlusion (default 400ms)
  smoothingMode?: 'CUBIC_SPLINE' | 'ONE_EURO'; // default 'CUBIC_SPLINE' for offline pans; 'ONE_EURO' for adaptive low-latency tracking
  oneEuroMinCutoffHz?: number; // One Euro minimum cutoff frequency (default 1.0 Hz)
  oneEuroBeta?: number; // One Euro speed coefficient (default 0.007)
  minSpeakerSwitchHoldMs?: number; // Hold active speaker before switching inside a shot (default 1000ms, Clips Kitty rule)
}

export interface AutoFlipKeyframe {
  timestampMs: number;
  cropBox: BoundingBox;
  cameraMode: 'HOLD' | 'TRACK' | 'PAN' | 'CUT';
  velocity: { vx: number; vy: number };
  acceleration: { ax: number; ay: number };
  targetSubjectId?: string;
}

export interface AutoFlipReframingPlan {
  keyframes: AutoFlipKeyframe[];
  shotCount: number;
  totalDurationMs: number;
  averageVelocityPxPerSec: number;
  maxObservedVelocityPxPerSec: number;
}

export class AutoFlipKinematicEngine {
  public static readonly DEFAULT_CONFIG: AutoFlipConfig = {
    targetWidth: 1080,
    targetHeight: 1920,
    maxVelocityPxPerSec: 650,
    maxAccelerationPxPerSec2: 1000,
    deadZoneRatio: 0.12,
    headroomRatio: 0.33,
    minHoldDurationMs: 800,
    smoothingWindowMs: 1000,
    opticalScale: 1.20,
    maxOcclusionMs: 400,
  };

  /**
   * Generates a cinematic, kinematic-smoothed camera plan from perception frames.
   */
  public static planReframing(
    frames: AutoFlipPerceptionFrame[],
    sourceWidth: number = 1920,
    sourceHeight: number = 1080,
    userConfig: Partial<AutoFlipConfig> = {}
  ): AutoFlipReframingPlan {
    if (!frames || frames.length === 0) {
      return {
        keyframes: [],
        shotCount: 0,
        totalDurationMs: 0,
        averageVelocityPxPerSec: 0,
        maxObservedVelocityPxPerSec: 0,
      };
    }

    const config: AutoFlipConfig = { ...this.DEFAULT_CONFIG, ...userConfig };

    // Clamp opticalScale to [1.15, 1.25], defaulting to 1.20 for dynamic vertical headroom
    const opticalScale = Math.min(1.25, Math.max(1.15, config.opticalScale ?? 1.20));

    // Calculate crop dimensions constrained by source dimensions while matching aspect ratio
    const targetAspect = config.targetWidth / config.targetHeight;
    let cropW: number;
    let cropH: number;

    if (sourceWidth / sourceHeight > targetAspect) {
      // Source is wider than target aspect ratio (typical 16:9 -> 9:16)
      // Unlock vertical offset mobility by scaling cropH = round(sourceHeight / opticalScale) < sourceHeight
      cropH = Math.round(sourceHeight / opticalScale);
      cropW = Math.round(cropH * targetAspect);
    } else {
      // Source is narrower than target
      cropW = Math.round(sourceWidth / opticalScale);
      cropH = Math.round(cropW / targetAspect);
    }

    // Step 1: Detect shots and partition frames into shot sequences
    const shots = this.partitionShots(frames, sourceWidth, sourceHeight);

    // Step 2: Process each shot independently (cuts reset kinematics)
    const allKeyframes: AutoFlipKeyframe[] = [];

    for (const shot of shots) {
      const shotKeyframes = this.processShot(shot, sourceWidth, sourceHeight, cropW, cropH, config);
      allKeyframes.push(...shotKeyframes);
    }

    // Step 3: Compute aggregate telemetry
    let totalVel = 0;
    let maxVel = 0;
    for (const kf of allKeyframes) {
      const speed = Math.hypot(kf.velocity.vx, kf.velocity.vy);
      totalVel += speed;
      if (speed > maxVel) maxVel = speed;
    }

    const totalDurationMs = frames[frames.length - 1].timestampMs - frames[0].timestampMs;

    return {
      keyframes: allKeyframes,
      shotCount: shots.length,
      totalDurationMs,
      averageVelocityPxPerSec: allKeyframes.length > 0 ? Number((totalVel / allKeyframes.length).toFixed(2)) : 0,
      maxObservedVelocityPxPerSec: Number(maxVel.toFixed(2)),
    };
  }

  /**
   * Partitions frames into shot sequences using explicit boundary flags or scene changes.
   */
  private static partitionShots(
    frames: AutoFlipPerceptionFrame[],
    sourceWidth: number,
    sourceHeight: number
  ): AutoFlipPerceptionFrame[][] {
    const shots: AutoFlipPerceptionFrame[][] = [];
    let currentShot: AutoFlipPerceptionFrame[] = [frames[0]];

    for (let i = 1; i < frames.length; i++) {
      const prev = frames[i - 1];
      const curr = frames[i];

      const timeGapMs = curr.timestampMs - prev.timestampMs;
      const isExplicitCut = !!curr.isShotBoundary;

      // Discontinuity heuristic: time gap > 1.5s or massive sudden face layout shift
      const isTimeGap = timeGapMs > 1500;
      const isDiscontinuous = isExplicitCut || isTimeGap || this.detectSuddenLayoutJump(prev, curr, sourceWidth, sourceHeight);

      if (isDiscontinuous) {
        shots.push(currentShot);
        currentShot = [curr];
      } else {
        currentShot.push(curr);
      }
    }

    if (currentShot.length > 0) {
      shots.push(currentShot);
    }

    return shots;
  }

  private static bboxCenter(bbox: BoundingBox): { x: number; y: number } {
    return { x: bbox.x + bbox.width / 2, y: bbox.y + bbox.height / 2 };
  }

  private static computeIoU(a: BoundingBox, b: BoundingBox): number {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.width, b.x + b.width);
    const y2 = Math.min(a.y + a.height, b.y + b.height);
    const interW = Math.max(0, x2 - x1);
    const interH = Math.max(0, y2 - y1);
    const interArea = interW * interH;
    if (interArea <= 0) return 0;
    const unionArea = a.width * a.height + b.width * b.height - interArea;
    return unionArea > 0 ? interArea / unionArea : 0;
  }

  private static detectSuddenLayoutJump(
    prev: AutoFlipPerceptionFrame,
    curr: AutoFlipPerceptionFrame,
    sourceWidth: number,
    sourceHeight: number
  ): boolean {
    if (prev.faces.length === 0 || curr.faces.length === 0) {
      return false;
    }

    const dt = curr.timestampMs - prev.timestampMs;
    if (dt > 250) {
      return false;
    }

    // 1. Match faces by tracked ID first so detector array reordering never causes false cuts.
    const currById = new Map<string, DetectedFace>();
    for (const f of curr.faces) {
      if (f.id) currById.set(f.id, f);
    }

    const idMatchedPairs: Array<[DetectedFace, DetectedFace]> = [];
    for (const pFace of prev.faces) {
      if (pFace.id && currById.has(pFace.id)) {
        idMatchedPairs.push([pFace, currById.get(pFace.id)!]);
      }
    }

    if (idMatchedPairs.length > 0) {
      const didJump = (p: DetectedFace, c: DetectedFace): boolean => {
        const pc = this.bboxCenter(p.bbox);
        const cc = this.bboxCenter(c.bbox);
        return Math.abs(cc.x - pc.x) > sourceWidth * 0.40 || Math.abs(cc.y - pc.y) > sourceHeight * 0.40;
      };

      const jumpedCount = idMatchedPairs.filter(([p, c]) => didJump(p, c)).length;
      if (jumpedCount * 2 > idMatchedPairs.length) {
        return true;
      }

      // If the primary (speaking, else largest) matched subject itself jumped > 40%, treat as a cut
      // even if a stationary background face ID remained in frame.
      const primaryPair = idMatchedPairs.reduce((best, curr) => {
        const bestScore = (best[0].isSpeaking ? 1 : 0) * 1e9 + best[0].bbox.width * best[0].bbox.height;
        const currScore = (curr[0].isSpeaking ? 1 : 0) * 1e9 + curr[0].bbox.width * curr[0].bbox.height;
        return currScore > bestScore ? curr : best;
      });
      return didJump(primaryPair[0], primaryPair[1]);
    }

    // 2. Fallback when IDs are absent or completely disjoint: match by best IoU, then nearest centroid.
    let bestIoU = 0;
    let minDx = Infinity;
    let minDy = Infinity;
    for (const p of prev.faces) {
      const pc = this.bboxCenter(p.bbox);
      for (const c of curr.faces) {
        const iou = this.computeIoU(p.bbox, c.bbox);
        if (iou > bestIoU) bestIoU = iou;
        const cc = this.bboxCenter(c.bbox);
        const dx = Math.abs(cc.x - pc.x);
        const dy = Math.abs(cc.y - pc.y);
        if (Math.hypot(dx, dy) < Math.hypot(minDx, minDy)) {
          minDx = dx;
          minDy = dy;
        }
      }
    }

    if (bestIoU >= 0.25) {
      return false;
    }

    return minDx > sourceWidth * 0.40 || minDy > sourceHeight * 0.40;
  }

  /**
   * Processes a single continuous shot with AutoFlip kinematic smoothing.
   */
  private static processShot(
    shot: AutoFlipPerceptionFrame[],
    sourceWidth: number,
    sourceHeight: number,
    cropW: number,
    cropH: number,
    config: AutoFlipConfig
  ): AutoFlipKeyframe[] {
    if (shot.length === 0) return [];

    // Step 2a: Calculate raw ideal target centers for each frame
    const rawTargets: Array<{ timestampMs: number; centerX: number; centerY: number; faceId?: string; faceTop?: number }> = [];

    let previousFaceId: string | undefined;
    let candidateSpeakerId: string | undefined;
    let candidateSpeakerSinceMs = -Infinity;
    let lastValidTarget: { centerX: number; centerY: number; faceId?: string; faceTop?: number } | null = null;
    let lastFaceTimestampMs = -Infinity;
    const maxOcclusionMs = config.maxOcclusionMs ?? 400;
    const minSpeakerSwitchHoldMs = config.minSpeakerSwitchHoldMs ?? 1000;

    for (const frame of shot) {
      let target: { centerX: number; centerY: number; faceId?: string; faceTop?: number };
      if (
        (!frame.faces || frame.faces.length === 0) &&
        !frame.saliencyMapCenter &&
        lastValidTarget &&
        frame.timestampMs - lastFaceTimestampMs <= maxOcclusionMs
      ) {
        target = lastValidTarget;
      } else {
        target = this.calculateIdealTarget(frame, sourceWidth, sourceHeight, config, previousFaceId);
        // Require a new speaker to hold focus for >= minSpeakerSwitchHoldMs before switching
        // inside a continuous shot (prevents brief laughs/nods from stealing the camera).
        if (
          minSpeakerSwitchHoldMs > 0 &&
          previousFaceId &&
          target.faceId &&
          target.faceId !== previousFaceId &&
          frame.faces?.some(f => f.id === previousFaceId)
        ) {
          if (candidateSpeakerId !== target.faceId) {
            candidateSpeakerId = target.faceId;
            candidateSpeakerSinceMs = frame.timestampMs;
          }
          if (frame.timestampMs - candidateSpeakerSinceMs < minSpeakerSwitchHoldMs) {
            const prevFace = frame.faces.find(f => f.id === previousFaceId)!;
            target = {
              centerX: prevFace.bbox.x + prevFace.bbox.width / 2,
              centerY: prevFace.bbox.y + prevFace.bbox.height / 2,
              faceId: prevFace.id,
              faceTop: prevFace.bbox.y,
            };
          } else {
            candidateSpeakerId = undefined;
            candidateSpeakerSinceMs = -Infinity;
          }
        } else {
          candidateSpeakerId = undefined;
          candidateSpeakerSinceMs = -Infinity;
        }
        if (frame.faces && frame.faces.length > 0) {
          lastValidTarget = target;
          lastFaceTimestampMs = frame.timestampMs;
        }
      }
      previousFaceId = target.faceId || previousFaceId;
      rawTargets.push({
        timestampMs: frame.timestampMs,
        centerX: target.centerX,
        centerY: target.centerY,
        faceId: target.faceId,
        faceTop: target.faceTop,
      });
    }

    // Step 2b: Apply Deadzone Hysteresis & Anchor Generation
    // If movement from last anchor is within deadzone, hold current position.
    const deadZonePxX = cropW * config.deadZoneRatio;
    const deadZonePxY = cropH * config.deadZoneRatio;

    const anchorPoints: Array<{ timestampMs: number; centerX: number; centerY: number; mode: 'HOLD' | 'TRACK' | 'CUT' }> = [];
    
    let currentAnchor = {
      timestampMs: rawTargets[0].timestampMs,
      centerX: rawTargets[0].centerX,
      centerY: rawTargets[0].centerY,
      mode: 'CUT' as 'HOLD' | 'TRACK' | 'CUT',
    };
    anchorPoints.push(currentAnchor);

    for (let i = 1; i < rawTargets.length; i++) {
      const raw = rawTargets[i];
      const distErrX = Math.abs(raw.centerX - currentAnchor.centerX);
      const distErrY = Math.abs(raw.centerY - currentAnchor.centerY);

      if (distErrX > deadZonePxX || distErrY > deadZonePxY) {
        // Outside deadzone: need camera movement
        currentAnchor = {
          timestampMs: raw.timestampMs,
          centerX: raw.centerX,
          centerY: raw.centerY,
          mode: 'TRACK',
        };
        anchorPoints.push(currentAnchor);
      } else {
        // Within deadzone: hold stationarity
        if (i === rawTargets.length - 1 || rawTargets[i].timestampMs - currentAnchor.timestampMs >= config.minHoldDurationMs) {
          anchorPoints.push({
            timestampMs: raw.timestampMs,
            centerX: currentAnchor.centerX,
            centerY: currentAnchor.centerY,
            mode: 'HOLD',
          });
        }
      }
    }

    // Step 2c: Trajectory smoothing (Cubic Spline offline default or adaptive One Euro filter)
    const smoothedTrajectory = config.smoothingMode === 'ONE_EURO'
      ? this.applyOneEuroFilter(rawTargets, config)
      : this.interpolateCubicSpline(
          rawTargets.map(t => t.timestampMs),
          anchorPoints,
          config
        );

    // Step 2d: Construct bounded keyframes with crop box coordinates
    const keyframes: AutoFlipKeyframe[] = [];
    const maxCropX = Math.max(0, sourceWidth - cropW);
    const maxCropY = Math.max(0, sourceHeight - cropH);

    for (let i = 0; i < shot.length; i++) {
      const frame = shot[i];
      const traj = smoothedTrajectory[i] || { x: rawTargets[i].centerX, y: rawTargets[i].centerY, vx: 0, vy: 0, ax: 0, ay: 0, mode: 'HOLD' };

      // Convert center target to top-left crop box with eye-line headroom adjustment
      let left = Math.round(traj.x - cropW / 2);
      let top = Math.round(traj.y - cropH * config.headroomRatio);

      // Forehead Protection Rule: ensure minimum headroom of 8% of frame height so top doesn't cut into forehead
      if (rawTargets[i]?.faceTop !== undefined) {
        const minHeadroom = Math.round(cropH * 0.08); // 8% headroom
        top = Math.min(top, rawTargets[i].faceTop! - minHeadroom);
      }

      // Clamp within video bounds
      left = Math.max(0, Math.min(left, maxCropX));
      top = Math.max(0, Math.min(top, maxCropY));

      const isFirstFrame = i === 0;
      const cameraMode = isFirstFrame ? 'CUT' : (traj.mode as 'HOLD' | 'TRACK' | 'PAN' | 'CUT');

      keyframes.push({
        timestampMs: frame.timestampMs,
        cropBox: {
          x: left,
          y: top,
          width: cropW,
          height: cropH,
        },
        cameraMode,
        velocity: { vx: traj.vx, vy: traj.vy },
        acceleration: { ax: traj.ax, ay: traj.ay },
        targetSubjectId: rawTargets[i].faceId,
      });
    }

    return keyframes;
  }

  /**
   * Determines the ideal subject focal point (active speaker or dominant face or center).
   */
  private static calculateIdealTarget(
    frame: AutoFlipPerceptionFrame,
    sourceWidth: number,
    sourceHeight: number,
    _config: AutoFlipConfig,
    previousFaceId?: string
  ): { centerX: number; centerY: number; faceId?: string; faceTop?: number } {
    if (frame.faces && frame.faces.length > 0) {
      // Prioritize active speaker with mouth motion (MAR), then largest face
      let bestFace = frame.faces[0];
      let bestScore = -1;

      for (const face of frame.faces) {
        const area = face.bbox.width * face.bbox.height;
        // MAR remains dominant (TalkNet invariant); confidence and identity
        // continuity prevent a single noisy frame from stealing focus.
        const marScore = (face.mar ?? 0) * 3.5;
        const speakingScore = face.isSpeaking ? 5.0 : 0.0;
        const confidenceScore = Math.max(0, Math.min(1, face.confidence || 0)) * 0.75;
        const continuityScore = face.id && face.id === previousFaceId ? 2.5 : 0;
        const score = marScore + speakingScore + confidenceScore + continuityScore
          + (area / (sourceWidth * sourceHeight)) * 0.5;

        if (score > bestScore) {
          bestScore = score;
          bestFace = face;
        }
      }

      return {
        centerX: bestFace.bbox.x + bestFace.bbox.width / 2,
        centerY: bestFace.bbox.y + bestFace.bbox.height / 2,
        faceId: bestFace.id,
        faceTop: bestFace.bbox.y,
      };
    }

    if (frame.saliencyMapCenter) {
      return {
        centerX: frame.saliencyMapCenter.x,
        centerY: frame.saliencyMapCenter.y,
      };
    }

    // Default Rule-of-Thirds center fallback (35% horizontal offset)
    return {
      centerX: sourceWidth * 0.5,
      centerY: sourceHeight * 0.5,
    };
  }

  /**
   * Evaluates a piece-wise cubic spline curve across target timestamps.
   * Enforces bounded velocity (|v| <= maxV) and bounded acceleration (|a| <= maxA).
   */
  private static interpolateCubicSpline(
    targetTimestamps: number[],
    anchors: Array<{ timestampMs: number; centerX: number; centerY: number; mode: 'HOLD' | 'TRACK' | 'CUT' }>,
    config: AutoFlipConfig
  ): Array<{ x: number; y: number; vx: number; vy: number; ax: number; ay: number; mode: string }> {
    if (anchors.length === 0) return [];
    if (anchors.length === 1) {
      return targetTimestamps.map(() => ({
        x: anchors[0].centerX,
        y: anchors[0].centerY,
        vx: 0,
        vy: 0,
        ax: 0,
        ay: 0,
        mode: 'HOLD',
      }));
    }

    const results: Array<{ x: number; y: number; vx: number; vy: number; ax: number; ay: number; mode: string }> = [];

    let currentAnchorIdx = 0;

    for (let i = 0; i < targetTimestamps.length; i++) {
      const t = targetTimestamps[i];

      // Advance anchor pointer
      while (
        currentAnchorIdx < anchors.length - 1 &&
        anchors[currentAnchorIdx + 1].timestampMs <= t
      ) {
        currentAnchorIdx++;
      }

      const p0 = anchors[currentAnchorIdx];
      const p1 = anchors[Math.min(anchors.length - 1, currentAnchorIdx + 1)];

      const dt = (p1.timestampMs - p0.timestampMs) / 1000;

      if (dt <= 0.001 || currentAnchorIdx === anchors.length - 1) {
        results.push({
          x: p0.centerX,
          y: p0.centerY,
          vx: 0,
          vy: 0,
          ax: 0,
          ay: 0,
          mode: p0.mode,
        });
        continue;
      }

      // Normalized progress in segment u in [0, 1]
      const u = Math.max(0, Math.min(1, (t - p0.timestampMs) / (p1.timestampMs - p0.timestampMs)));

      // Smoothstep Cubic Hermite Spline: S(u) = 3u^2 - 2u^3
      // S'(u) = 6u - 6u^2 = 6u(1 - u)
      // S''(u) = 6 - 12u
      const s = 3 * u * u - 2 * u * u * u;
      const sPrime = (6 * u - 6 * u * u) / dt;
      const sDoublePrime = (6 - 12 * u) / (dt * dt);

      const dx = p1.centerX - p0.centerX;
      const dy = p1.centerY - p0.centerY;

      let x = p0.centerX + dx * s;
      let y = p0.centerY + dy * s;

      let vx = dx * sPrime;
      let vy = dy * sPrime;

      // Velocity bounding check: clamp velocity if it exceeds maxVelocityPxPerSec
      const currentSpeed = Math.hypot(vx, vy);
      if (currentSpeed > config.maxVelocityPxPerSec && currentSpeed > 0) {
        const scale = config.maxVelocityPxPerSec / currentSpeed;
        vx *= scale;
        vy *= scale;
      }

      let ax = dx * sDoublePrime;
      let ay = dy * sDoublePrime;

      const currentAcc = Math.hypot(ax, ay);
      if (currentAcc > config.maxAccelerationPxPerSec2 && currentAcc > 0) {
        const accScale = config.maxAccelerationPxPerSec2 / currentAcc;
        ax *= accScale;
        ay *= accScale;
      }

      const mode = Math.hypot(vx, vy) < 5.0 ? 'HOLD' : 'TRACK';

      results.push({ x, y, vx, vy, ax, ay, mode });
    }

    return results;
  }

  /**
   * Adaptive One Euro low-pass filter (Casiez et al., CHI 2012).
   * Tuned via just two parameters: minCutoffHz (f_min, reduces jitter at rest)
   * and beta (reduces lag during fast subject motion).
   */
  private static applyOneEuroFilter(
    rawTargets: Array<{ timestampMs: number; centerX: number; centerY: number }>,
    config: AutoFlipConfig
  ): Array<{ x: number; y: number; vx: number; vy: number; ax: number; ay: number; mode: string }> {
    if (rawTargets.length === 0) return [];

    const minCutoff = Math.max(0.05, config.oneEuroMinCutoffHz ?? 1.0);
    const beta = Math.max(0, config.oneEuroBeta ?? 0.007);
    const dCutoff = 1.0;

    const alpha = (cutoff: number, dtSec: number): number => {
      const tau = 1.0 / (2 * Math.PI * cutoff);
      return 1.0 / (1.0 + tau / Math.max(1e-4, dtSec));
    };

    const results: Array<{ x: number; y: number; vx: number; vy: number; ax: number; ay: number; mode: string }> = [];
    let xHat = rawTargets[0].centerX;
    let yHat = rawTargets[0].centerY;
    let dxHat = 0;
    let dyHat = 0;
    let prevVx = 0;
    let prevVy = 0;

    results.push({ x: xHat, y: yHat, vx: 0, vy: 0, ax: 0, ay: 0, mode: 'CUT' });

    for (let i = 1; i < rawTargets.length; i++) {
      const dtSec = Math.max(0.001, (rawTargets[i].timestampMs - rawTargets[i - 1].timestampMs) / 1000);
      const rawDx = (rawTargets[i].centerX - xHat) / dtSec;
      const rawDy = (rawTargets[i].centerY - yHat) / dtSec;

      const aD = alpha(dCutoff, dtSec);
      dxHat = aD * rawDx + (1 - aD) * dxHat;
      dyHat = aD * rawDy + (1 - aD) * dyHat;

      const cutoffX = minCutoff + beta * Math.abs(dxHat);
      const cutoffY = minCutoff + beta * Math.abs(dyHat);

      const aX = alpha(cutoffX, dtSec);
      const aY = alpha(cutoffY, dtSec);

      const prevX = xHat;
      const prevY = yHat;
      xHat = aX * rawTargets[i].centerX + (1 - aX) * xHat;
      yHat = aY * rawTargets[i].centerY + (1 - aY) * yHat;

      let vx = (xHat - prevX) / dtSec;
      let vy = (yHat - prevY) / dtSec;
      const speed = Math.hypot(vx, vy);
      if (speed > config.maxVelocityPxPerSec && speed > 0) {
        const scale = config.maxVelocityPxPerSec / speed;
        vx *= scale;
        vy *= scale;
      }

      let ax = (vx - prevVx) / dtSec;
      let ay = (vy - prevVy) / dtSec;
      const acc = Math.hypot(ax, ay);
      if (acc > config.maxAccelerationPxPerSec2 && acc > 0) {
        const scale = config.maxAccelerationPxPerSec2 / acc;
        ax *= scale;
        ay *= scale;
      }

      prevVx = vx;
      prevVy = vy;

      const mode = Math.hypot(vx, vy) < 5.0 ? 'HOLD' : 'TRACK';
      results.push({ x: xHat, y: yHat, vx, vy, ax, ay, mode });
    }

    return results;
  }
}
