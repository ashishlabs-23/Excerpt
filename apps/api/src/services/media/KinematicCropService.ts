/**
 * KinematicCropService
 *
 * Bridges AutoFlipKinematicEngine (Google AutoFlip CVPR 2020) with FFmpeg.
 * Converts a kinematic reframing plan into a piecewise-linear FFmpeg crop
 * filter expression using `if(lte(t,...))` nesting.
 *
 * Pure computation — no I/O, no database calls.
 */

import {
  AutoFlipKinematicEngine,
  AutoFlipReframingPlan,
  AutoFlipKeyframe,
  AutoFlipPerceptionFrame,
  AutoFlipConfig,
} from '@excerpt/clipping-core';

export interface FaceDataPoint {
  time: number;  // seconds
  x: number;
  y: number;
  w: number;
  h: number;
  id?: string;
  confidence?: number;
  mar?: number;
  isSpeaking?: boolean;
}

export interface KinematicTrajectoryResult {
  plan: AutoFlipReframingPlan;
  keyframes: AutoFlipKeyframe[];
}

export class KinematicCropService {
  /**
   * Converts raw face bounding-box data points into AutoFlip perception frames
   * and runs the kinematic engine, returning a reframing plan.
   */
  computeTrajectory(
    faceData: FaceDataPoint[],
    sourceWidth: number,
    sourceHeight: number,
    targetWidth: number,
    targetHeight: number
  ): KinematicTrajectoryResult {
    if (!faceData || faceData.length === 0) {
      const emptyPlan = AutoFlipKinematicEngine.planReframing([], sourceWidth, sourceHeight, {
        targetWidth,
        targetHeight,
      });
      return { plan: emptyPlan, keyframes: [] };
    }

    // Filter invalid/non-finite detections, normalize clip-local ms, and group multiple faces per timestamp
    const frameMap = new Map<number, AutoFlipPerceptionFrame['faces']>();
    for (const fd of faceData) {
      if (
        !Number.isFinite(fd.time) ||
        !Number.isFinite(fd.x) ||
        !Number.isFinite(fd.y) ||
        !Number.isFinite(fd.w) ||
        !Number.isFinite(fd.h) ||
        fd.w <= 0 ||
        fd.h <= 0
      ) {
        continue;
      }
      const timestampMs = Math.max(0, Math.round(fd.time * 1000));
      const existing = frameMap.get(timestampMs) ?? [];
      existing.push({
        bbox: {
          x: Math.max(0, fd.x),
          y: Math.max(0, fd.y),
          width: fd.w,
          height: fd.h,
        },
        id: fd.id,
        confidence: Math.max(0, Math.min(1, fd.confidence ?? 0.9)),
        mar: Math.max(0, fd.mar ?? 0),
        isSpeaking: fd.isSpeaking,
      });
      frameMap.set(timestampMs, existing);
    }

    if (frameMap.size === 0) {
      const emptyPlan = AutoFlipKinematicEngine.planReframing([], sourceWidth, sourceHeight, {
        targetWidth,
        targetHeight,
      });
      return { plan: emptyPlan, keyframes: [] };
    }

    const frames: AutoFlipPerceptionFrame[] = Array.from(frameMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([timestampMs, faces]) => ({ timestampMs, faces }));

    const userConfig: Partial<AutoFlipConfig> = {
      targetWidth,
      targetHeight,
    };

    const plan = AutoFlipKinematicEngine.planReframing(frames, sourceWidth, sourceHeight, userConfig);

    return { plan, keyframes: plan.keyframes };
  }

  /**
   * Builds a piecewise-linear FFmpeg crop filter string from a kinematic
   * reframing plan.
   *
   * With 1 keyframe → static crop: `crop=W:H:X:Y`
   * With N keyframes → nested if(lte(t,...)) piecewise-linear interpolation.
   *
   * Returns a valid FFmpeg `-vf` filter string ready to use directly.
   */
  buildCropFilterFromTrajectory(
    result: KinematicTrajectoryResult,
    targetW: number,
    targetH: number
  ): string {
    const { keyframes } = result;

    if (keyframes.length === 0) {
      // No trajectory data — retain the whole source. This is always a valid
      // crop, including portrait, landscape, SD, and 4K inputs; the render
      // scale stage is responsible for producing targetW x targetH.
      return 'crop=iw:ih:0:0';
    }

    if (keyframes.length === 1) {
      // Single keyframe — static crop
      const kf = keyframes[0];
      const x = Math.round(kf.cropBox.x);
      const y = Math.round(kf.cropBox.y);
      return `crop=${targetW}:${targetH}:${x}:${y}`;
    }

    // Multiple keyframes — build piecewise-linear expressions for x and y
    const exprX = this._buildPiecewiseLinearExpr(
      keyframes.map((kf) => ({
        t: kf.timestampMs / 1000,
        v: kf.cropBox.x,
      }))
    );
    const exprY = this._buildPiecewiseLinearExpr(
      keyframes.map((kf) => ({
        t: kf.timestampMs / 1000,
        v: kf.cropBox.y,
      }))
    );

    return `crop=${targetW}:${targetH}:${exprX}:${exprY}`;
  }

  /**
   * Builds a piecewise-linear FFmpeg expression from an array of {t, v} keypoints.
   *
   * Result form (innermost last):
   *   if(lte(t,T1),V1,if(lte(t,T2),V1+(V2-V1)*(t-T1)/(T2-T1),...,VN))
   */
  private _buildPiecewiseLinearExpr(keypoints: Array<{ t: number; v: number }>): string {
    if (keypoints.length === 0) return '0';
    if (keypoints.length === 1) return String(Math.round(keypoints[0].v));

    // Build from right to left: start with the last value as the default
    let expr = String(Math.round(keypoints[keypoints.length - 1].v));

    for (let i = keypoints.length - 2; i >= 0; i--) {
      const p0 = keypoints[i];
      const p1 = keypoints[i + 1];
      const dt = p1.t - p0.t;

      let segExpr: string;

      if (dt <= 0.0001 || Math.abs(p1.v - p0.v) < 0.5) {
        // No time delta or negligible value change — hold constant at p0.v
        segExpr = String(Math.round(p0.v));
      } else {
        const dv = p1.v - p0.v;
        const t0 = p0.t.toFixed(4);
        const dtStr = dt.toFixed(4);
        const v0 = Math.round(p0.v);
        const dvStr = dv.toFixed(4);
        // Linear interpolation: V0 + (V1-V0)*(t-T0)/(T1-T0)
        segExpr = `${v0}+(${dvStr})*(t-${t0})/${dtStr}`;
      }

      expr = `if(lte(t,${p1.t.toFixed(4)}),${segExpr},${expr})`;
    }

    return expr;
  }
}
