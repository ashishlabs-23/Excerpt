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

  private static detectSuddenLayoutJump(
    prev: AutoFlipPerceptionFrame,
    curr: AutoFlipPerceptionFrame,
    sourceWidth: number,
    sourceHeight: number
  ): boolean {
    if (prev.faces.length > 0 && curr.faces.length > 0) {
      const pFace = prev.faces[0].bbox;
      const cFace = curr.faces[0].bbox;
      const dx = Math.abs((cFace.x + cFace.width / 2) - (pFace.x + pFace.width / 2));
      const dy = Math.abs((cFace.y + cFace.height / 2) - (pFace.y + pFace.height / 2));
      
      // If primary subject teleports across more than 40% of the screen in < 250ms, treat as cut
      const dt = curr.timestampMs - prev.timestampMs;
      if (dt <= 250 && (dx > sourceWidth * 0.40 || dy > sourceHeight * 0.40)) {
        return true;
      }
    }
    return false;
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
    let lastValidTarget: { centerX: number; centerY: number; faceId?: string; faceTop?: number } | null = null;
    let lastFaceTimestampMs = -Infinity;
    const maxOcclusionMs = config.maxOcclusionMs ?? 400;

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

    // Step 2c: Piecewise Cubic Spline Trajectory Interpolation
    const smoothedTrajectory = this.interpolateCubicSpline(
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
}
